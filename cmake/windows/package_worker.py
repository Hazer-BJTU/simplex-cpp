"""Package one fresh CMake installation of the Windows x64 Release worker."""
import argparse
from contextlib import contextmanager
from email.parser import Parser
import gzip
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
from uuid import uuid4

REPO = Path(__file__).resolve().parents[2]


def git(*args):
    return subprocess.check_output(["git", *args], cwd=REPO)


def package_source(build):
    source = json.loads((build / "windows-build-source.json").read_bytes())
    if source["sourceRevision"] != git("rev-parse", "HEAD").decode("ascii").strip():
        raise ValueError("Build this source revision before packaging its resources and notices")
    # CMake installs editable schemas and prompts from the checkout. Directory
    # install rules also pick up ignored files placed inside a schema directory.
    changes = git("status", "--porcelain=v1", "-z", "--untracked-files=all", "--", ".")
    ignored_schemas = git("ls-files", "--others", "--ignored", "--exclude-standard", "-z", "--",
                          ":(glob)tools/**/schemas/**", ":(glob)loop/**/schemas/**")
    source["modifiedCheckout"] = source["modifiedCheckout"] or bool(changes or ignored_schemas)
    return source


def install_repository_notices(root, revision):
    files = {"LICENSE": root / "LICENSE", "cmake/windows/WORKER_PACKAGE.md": root / "README.md"}
    for entry in git("ls-tree", "-rz", "--name-only", revision, "--", "third_party/license").split(b"\0"):
        if entry:
            path = entry.decode("utf-8")
            files[path] = root / "third_party_licenses" / Path(path).relative_to("third_party/license")
    for source, destination in files.items():
        destination.parent.mkdir(parents=True, exist_ok=True)
        destination.write_bytes(git("cat-file", "blob", f"{revision}:{source}"))


def build_info(build):
    info = json.loads((build / "windows-toolchain-Release.json").read_bytes())
    version = (REPO / "VERSION").read_text().strip()
    if (not re.fullmatch(r"(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}", version)
            or info["version"] != version or info["configuration"] != "Release"
            or info["compiler"] != "MSVC" or info["architecture"] != "x64"
            or info["runtimeLibrary"] != "MultiThreadedDLL" or info["triplet"] != "x64-windows-simplex"
            or not info["msvcTools"] or not info["windowsSdk"]):
        raise ValueError("Expected the x64 MSVC Release build from cmake/windows/prepare.ps1")
    cache = dict(re.findall(r"^([^:#/\n]+):\w+=(.*)$", (build / "CMakeCache.txt").read_text(), re.M))
    if not REPO.samefile(cache["CMAKE_HOME_DIRECTORY"]) or cache["SIMPLEX_INSTALL_EXAMPLES"] != "OFF":
        raise ValueError("Use a Release build of this checkout with SIMPLEX_INSTALL_EXAMPLES=OFF")
    installed = Path(cache["VCPKG_INSTALLED_DIR"])
    source = package_source(build)
    info.update(source)
    if "vcpkgBaseline" not in info:
        info["vcpkgBaseline"] = json.loads(git("cat-file", "blob", source["sourceRevision"] +
                                               ":cmake/windows/vcpkg.json"))["builtin-baseline"]
    packages = {}
    for paragraph in (installed / "vcpkg/status").read_text(encoding="utf-8").strip().split("\n\n"):
        record = Parser().parsestr(paragraph)
        if record["Architecture"] == info["triplet"] and record["Status"] == "install ok installed" and not record["Feature"]:
            packages[record["Package"]] = {"version": record["Version"], "portVersion": int(record["Port-Version"] or 0),
                                          "abi": record["Abi"]}
    if not {"boost-headers", "openssl", "simplex-sqlite-source", "yaml-cpp", "json-schema-validator", "nlohmann-json"} <= packages.keys():
        raise ValueError("Incomplete vcpkg target status for the worker build")
    info["dependencies"] = dict(sorted(packages.items()))
    return info, installed / info["triplet"]


def archive_tree(root, archive):
    # Normalize metadata and order, including the gzip header. The same input
    # files yield the same archive even when staged in different directories.
    with archive.open("wb") as output, gzip.GzipFile(filename="", mode="wb", fileobj=output, mtime=0) as gz, \
            tarfile.open(fileobj=gz, mode="w", format=tarfile.PAX_FORMAT) as tar:
        for path in [root, *sorted(root.rglob("*"), key=lambda p: p.relative_to(root).as_posix())]:
            if path.is_symlink() or not (path.is_file() or path.is_dir()):
                raise ValueError(f"Unexpected release entry: {path}")
            member = tar.gettarinfo(str(path), path.relative_to(root.parent).as_posix())
            member.mtime = member.uid = member.gid = 0
            member.uname = member.gname = ""
            member.mode = 0o755 if member.isdir() or path.suffix.lower() == ".exe" else 0o644
            if member.isdir():
                tar.addfile(member)
            else:
                with path.open("rb") as source:
                    tar.addfile(member, source)


def retire_directory(directory, scratch):
    try:
        directory.rename(scratch / ("retired-" + uuid4().hex))
    except OSError as error:
        print(f"Warning: obsolete package files retained for later cleanup at {directory}: {error}", file=sys.stderr)


def current_journal(workspace):
    active = workspace / "active"
    if active.is_dir():  # Previous packagers stored the journal at this name.
        return active
    if not active.exists():
        return None
    name = active.read_text(encoding="ascii")
    if not re.fullmatch(r"journal-[0-9a-f]{32}", name):
        raise ValueError(f"Invalid package publication pointer: {active}")
    return workspace / name


def release_journal(journal, scratch):
    active = scratch.parent / "active"
    if journal != active:
        try:
            active.unlink()
        except OSError as error:
            print(f"Warning: package journal retained for later cleanup at {active}: {error}", file=sys.stderr)
            return
    retire_directory(journal, scratch)


def finish_publication(output, active, scratch):
    """Roll back before the new checksum manifest commits, then retire the journal."""
    record = json.loads((active / "state.json").read_bytes())
    name = record["archive"]
    if (record.get("output") != str(output.resolve())
            or not re.fullmatch(r"simplex-worker-v\d+\.\d+\.\d+-windows-x86_64-msvc\.tar\.gz", name)
            or not all(isinstance(record[key], bool) for key in ("hadArchive", "hadSums"))):
        raise ValueError(f"Invalid package publication journal: {active}")
    if (active / "next-sums").exists():
        for saved, target, present in (("old-archive", name, record["hadArchive"]),
                                       ("old-sums", "SHA256SUMS", record["hadSums"])):
            if (active / saved).exists():
                (active / saved).replace(output / target)
            elif present is False:
                (output / target).unlink(missing_ok=True)
    release_journal(active, scratch)


@contextmanager
def locked_output(output):
    """Recover the public file pair even when the next build cannot be packaged."""
    output.mkdir(parents=True, exist_ok=True)
    identity = output.stat()
    workspace = output.parent / f".simplex-pack-{identity.st_dev:x}-{identity.st_ino:x}"
    workspace.mkdir(exist_ok=True)
    with (workspace / "lock").open("a+b") as lock:
        lock.seek(0)
        if os.name == "nt":
            import msvcrt
            msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        with tempfile.TemporaryDirectory(dir=workspace, prefix="attempt-", ignore_cleanup_errors=True) as temp:
            scratch = Path(temp)
            journal = current_journal(workspace)
            if journal is not None:
                finish_publication(output, journal, scratch)
            # A process exit can leave a staging directory, or a journal whose
            # pointer was already cleared. Retry their retirement under the lock.
            for entry in workspace.iterdir():
                if entry != scratch and entry != journal and (entry.name.startswith("attempt-")
                        or re.fullmatch(r"journal-[0-9a-f]{32}", entry.name)):
                    retire_directory(entry, scratch)
            yield scratch


def publish_pair(output, archive, manifest, scratch):
    pointer = scratch.parent / "active"
    if pointer.exists():
        raise OSError(f"Previous publication journal is still in use: {pointer}")
    active = scratch.parent / ("journal-" + uuid4().hex)
    old_archive, old_sums = output / archive.name, output / manifest.name
    for previous in (old_archive, old_sums):
        if previous.is_symlink() or (previous.exists() and not previous.is_file()):
            raise ValueError(f"Expected a regular package output: {previous}")
    record = {"output": str(output.resolve()), "archive": archive.name,
              "hadArchive": old_archive.exists(), "hadSums": old_sums.exists()}
    active.mkdir()
    (active / "state.json").write_text(json.dumps(record), encoding="ascii")
    manifest.replace(active / "next-sums")
    archive.replace(active / "next-archive")
    marker = scratch / "pointer"
    marker.write_text(active.name, encoding="ascii")
    marker.rename(pointer)
    try:
        # Withdraw the old manifest before changing the archive. A reader
        # denying delete access leaves the old pair intact at this step.
        if record["hadSums"]:
            old_sums.replace(active / "old-sums")
        if record["hadArchive"]:
            old_archive.replace(active / "old-archive")
        (active / "next-archive").replace(old_archive)
        (active / "next-sums").replace(old_sums)
    except BaseException:
        finish_publication(output, active, scratch)
        raise
    # The new manifest committed the pair. Only obsolete files remain.
    release_journal(active, scratch)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("build", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    build, output = args.build.resolve(), args.output.resolve()
    with locked_output(output) as scratch:
        info, triplet = build_info(build)
        name = f'simplex-worker-v{info["version"]}-windows-x86_64-msvc'
        root = scratch / name
        subprocess.run(["cmake", "--install", str(build), "--config", "Release", "--prefix", str(root)], check=True)
        images = (build / "windows-images-Release.txt").read_text(encoding="utf-8").splitlines()
        for image in images:
            if not (root / "bin" / image).is_file():
                raise ValueError(f"Missing CMake runtime or plugin: {image}")
        plugins = {p.relative_to(root / "bin").as_posix() for p in (root / "bin/plugins").rglob("*") if p.is_file()}
        if plugins != {image for image in images if image.startswith("plugins/")}:
            raise ValueError("Plugin directories must contain exactly the installed CMake modules")
        install_repository_notices(root, info["sourceRevision"])
        notices = root / "third_party_licenses"
        # Boost and the overlay libraries already have project-maintained
        # notices. Include the notice for the exact OpenSSL port we deliver.
        (notices / "openssl").mkdir()
        shutil.copyfile(triplet / "share/openssl/copyright", notices / "openssl/LICENSE")
        info["binaries"] = sorted(p.relative_to(root).as_posix() for p in (root / "bin").rglob("*")
                                  if p.suffix.lower() in {".dll", ".exe"})
        after_install = package_source(build)
        if after_install["sourceRevision"] != info["sourceRevision"]:
            raise ValueError("Build revision changed while staging the worker")
        info["modifiedCheckout"] |= after_install["modifiedCheckout"]
        (root / "BUILD-INFO.json").write_text(json.dumps(info, ensure_ascii=True, indent=2) + "\n",
                                             encoding="utf-8", newline="\n")
        archive = scratch / (name + ".tar.gz")
        archive_tree(root, archive)
        with archive.open("rb") as stream:
            digest = hashlib.file_digest(stream, "sha256").hexdigest()
        manifest = scratch / "SHA256SUMS"
        manifest.write_text(f"{digest}  {archive.name}\n", encoding="ascii", newline="\n")
        publish_pair(output, archive, manifest, scratch)
        print(f"{digest}  {archive.name}")


if __name__ == "__main__":
    main()
