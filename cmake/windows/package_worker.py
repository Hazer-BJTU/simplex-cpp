"""Package one fresh CMake installation of the Windows x64 Release worker."""
import argparse
from email.parser import Parser
import gzip
import hashlib
import json
from pathlib import Path
import re
import shutil
import subprocess
import tarfile
import tempfile

REPO = Path(__file__).resolve().parents[2]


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
    source = json.loads((build / "windows-build-source.json").read_bytes())
    if source["sourceRevision"] != subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=REPO, text=True).strip():
        raise ValueError("Build this source revision before packaging its resources and notices")
    info.update(source)
    info["vcpkgBaseline"] = json.loads((REPO / "cmake/windows/vcpkg.json").read_bytes())["builtin-baseline"]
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


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("build", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    build, output = args.build.resolve(), args.output.resolve()
    info, triplet = build_info(build)
    name = f'simplex-worker-v{info["version"]}-windows-x86_64-msvc'
    output.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=output.parent, prefix="stage-windows-") as scratch:
        root = Path(scratch) / name
        subprocess.run(["cmake", "--install", str(build), "--config", "Release", "--prefix", str(root)], check=True)
        images = (build / "windows-images-Release.txt").read_text(encoding="utf-8").splitlines()
        for image in images:
            if not (root / "bin" / image).is_file():
                raise ValueError(f"Missing CMake runtime or plugin: {image}")
        plugins = {p.relative_to(root / "bin").as_posix() for p in (root / "bin/plugins").rglob("*") if p.is_file()}
        if plugins != {image for image in images if image.startswith("plugins/")}:
            raise ValueError("Plugin directories must contain exactly the installed CMake modules")
        shutil.copyfile(REPO / "LICENSE", root / "LICENSE")
        shutil.copyfile(Path(__file__).with_name("WORKER_PACKAGE.md"), root / "README.md")
        notices = root / "third_party_licenses"
        shutil.copytree(REPO / "third_party/license", notices)
        # Boost and the overlay libraries already have project-maintained
        # notices. Include the notice for the exact OpenSSL port we deliver.
        (notices / "openssl").mkdir()
        shutil.copyfile(triplet / "share/openssl/copyright", notices / "openssl/LICENSE")
        info["binaries"] = sorted(p.relative_to(root).as_posix() for p in (root / "bin").rglob("*")
                                  if p.suffix.lower() in {".dll", ".exe"})
        (root / "BUILD-INFO.json").write_text(json.dumps(info, ensure_ascii=True, indent=2) + "\n",
                                             encoding="utf-8", newline="\n")
        archive = Path(scratch) / (name + ".tar.gz")
        archive_tree(root, archive)
        with archive.open("rb") as stream:
            digest = hashlib.file_digest(stream, "sha256").hexdigest()
        manifest = Path(scratch) / "SHA256SUMS"
        manifest.write_text(f"{digest}  {archive.name}\n", encoding="ascii", newline="\n")
        archive.replace(output / archive.name)
        manifest.replace(output / manifest.name)
        print(f"{digest}  {archive.name}")


if __name__ == "__main__":
    main()
