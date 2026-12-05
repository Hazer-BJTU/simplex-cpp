"""Regression tests for Windows package provenance and publishing the public file pair."""
from contextlib import ExitStack, redirect_stderr
import hashlib
from io import StringIO
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

# The release build records checkout cleanliness after running CTest.
sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import package_worker as package


class SourceProvenance(unittest.TestCase):
    def test_repeated_publication_in_ignored_output_keeps_clean_source(self):
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp)
            repo = base / "repo"
            subprocess.run(["git", "init", "-q", repo], check=True)
            shutil.copyfile(package.REPO / ".gitignore", repo / ".gitignore")
            with patch.object(package, "REPO", repo):
                package.git("add", ".gitignore")
                package.git("-c", "commit.gpgSign=false", "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
                            "commit", "-qm", "ignore generated outputs")
                revision = package.git("rev-parse", "HEAD").decode("ascii").strip()
                (base / "windows-build-source.json").write_text(json.dumps({"sourceRevision": revision, "modifiedCheckout": False}))
                output = repo / "worker-release"
                for data in (b"first", b"second"):
                    with package.locked_output(output) as scratch:
                        archive, sums = scratch / Publication.name, scratch / "SHA256SUMS"
                        archive.write_bytes(data)
                        sums.write_text(f"{hashlib.sha256(data).hexdigest()}  {archive.name}\n")
                        self.assertFalse(package.package_source(base)["modifiedCheckout"])
                        package.publish_pair(output, archive, sums, scratch)
                    self.assertEqual(package.git("status", "--porcelain", "--untracked-files=all"), b"")
                (repo / "local-schema.yaml").touch()
                self.assertTrue(package.package_source(base)["modifiedCheckout"])

    def test_post_build_edits_cannot_yield_clean_worktree_resources(self):
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp)
            repo, build, staged = (base / part for part in ("repo", "build", "staged"))
            for path in (repo, build, staged):
                path.mkdir()
            readme = repo / "cmake/windows/WORKER_PACKAGE.md"
            readme.parent.mkdir(parents=True)
            readme.write_text("committed guide\n", encoding="utf-8")
            notice = repo / "third_party/license/example/LICENSE"
            notice.parent.mkdir(parents=True)
            notice.write_text("committed notice\n", encoding="utf-8")
            (repo / "LICENSE").write_text("project license\n", encoding="utf-8")
            (repo / "VERSION").write_text("1.0.0\n", encoding="ascii")
            (repo / ".gitignore").write_text("*.ignored\n", encoding="ascii")
            triplet = "x64-windows-simplex"
            (build / "windows-toolchain-Release.json").write_text(json.dumps({
                "version": "1.0.0", "configuration": "Release", "compiler": "MSVC", "architecture": "x64",
                "runtimeLibrary": "MultiThreadedDLL", "triplet": triplet, "msvcTools": "14.52", "windowsSdk": "10.0",
            }), encoding="ascii")
            installed = base / "installed"
            (installed / "vcpkg").mkdir(parents=True)
            ports = ["boost-headers", "openssl", "simplex-sqlite-source", "yaml-cpp", "json-schema-validator", "nlohmann-json"]
            (installed / "vcpkg/status").write_text("\n\n".join(
                f"Package: {port}\nArchitecture: {triplet}\nStatus: install ok installed\nVersion: 1"
                for port in ports), encoding="ascii")
            (build / "CMakeCache.txt").write_text(
                f"CMAKE_HOME_DIRECTORY:INTERNAL={repo.as_posix()}\nSIMPLEX_INSTALL_EXAMPLES:BOOL=OFF\n"
                f"VCPKG_INSTALLED_DIR:PATH={installed.as_posix()}\n", encoding="utf-8")
            subprocess.run(["git", "init", "-q", repo], check=True)
            subprocess.run(["git", "add", "."], cwd=repo, check=True)
            subprocess.run(["git", "-c", "commit.gpgSign=false", "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
                            "commit", "-qm", "resources"], cwd=repo, check=True)
            with patch.object(package, "REPO", repo):
                revision = package.git("rev-parse", "HEAD").decode("ascii").strip()
                stamp = build / "windows-build-source.json"
                clean = {"sourceRevision": revision, "modifiedCheckout": False, "vcpkgBaseline": "recorded"}
                stamp.write_text(json.dumps(clean))
                self.assertFalse(package.build_info(build)[0]["modifiedCheckout"])
                readme.write_text("later guide\n", encoding="utf-8")
                notice.write_text("later notice\n", encoding="utf-8")
                self.assertTrue(package.build_info(build)[0]["modifiedCheckout"])
                package.install_repository_notices(staged, revision)
                for source, dest in ((readme, staged / "README.md"),
                                     (notice, staged / "third_party_licenses/example/LICENSE")):
                    expected = package.git("cat-file", "blob", revision + ":" + source.relative_to(repo).as_posix())
                    self.assertEqual(dest.read_bytes(), expected)
                package.git("restore", ".")
                extra = repo / "tools/example/schemas/extra.ignored"
                extra.parent.mkdir(parents=True)
                extra.write_text("installed by CMake", encoding="ascii")
                self.assertTrue(package.package_source(build)["modifiedCheckout"])
                extra.unlink()
                self.assertFalse(package.package_source(build)["modifiedCheckout"])
                stamp.write_text(json.dumps(clean | {"modifiedCheckout": True}))
                self.assertTrue(package.package_source(build)["modifiedCheckout"])


class Publication(unittest.TestCase):
    name = "simplex-worker-v1.0.0-windows-x86_64-msvc.tar.gz"

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.base = Path(temp.name)
        self.output = self.base / "output"
        self.output.mkdir()
        self.archive = self.base / self.name
        self.sums = self.base / "SHA256SUMS"

    def candidate(self, data):
        self.archive.write_bytes(data)
        self.sums.write_text(f"{hashlib.sha256(data).hexdigest()}  {self.name}\n", encoding="ascii")

    def installed(self, data):
        self.assertEqual((self.output / self.name).read_bytes(), data)
        self.assertEqual((self.output / "SHA256SUMS").read_text(encoding="ascii"),
                         f"{hashlib.sha256(data).hexdigest()}  {self.name}\n")

    def publish(self):
        with package.locked_output(self.output) as scratch:
            package.publish_pair(self.output, self.archive, self.sums, scratch)

    @unittest.skipUnless(os.name == "nt", "Windows file sharing")
    def test_locked_manifest_preserves_previous_pair(self):
        self.candidate(b"old")
        self.publish()
        self.candidate(b"new")
        with (self.output / "SHA256SUMS").open("rb"), self.assertRaises(PermissionError):
            self.publish()
        self.installed(b"old")

    def test_manifest_failure_rolls_back_and_preserves_other_outputs(self):
        unrelated = self.output / "retain.txt"
        unrelated.write_bytes(b"retain")
        self.candidate(b"old")
        self.publish()
        replace = Path.replace

        def fail_manifest(path, destination):
            if path.name == "next-sums" and destination == self.output / "SHA256SUMS":
                self.assertEqual((self.output / self.name).read_bytes(), b"new")
                raise OSError("manifest publication interrupted")
            return replace(path, destination)

        self.candidate(b"new")
        with patch.object(Path, "replace", fail_manifest), self.assertRaisesRegex(OSError, "interrupted"):
            self.publish()
        self.installed(b"old")
        self.assertEqual(unrelated.read_bytes(), b"retain")
        self.candidate(b"retry")
        self.publish()
        self.installed(b"retry")

    def test_recovery_after_publisher_exit(self):
        self.candidate(b"old")
        self.publish()
        self.candidate(b"uncommitted")
        script = """import os, sys
from pathlib import Path
sys.path.insert(0, sys.argv[1])
from package_worker import locked_output, publish_pair
replace = Path.replace
def interrupt(source, target):
    if source.name == 'next-sums':
        print('archive published', flush=True)
        sys.stdin.readline()
        os._exit(19)
    return replace(source, target)
Path.replace = interrupt
output, archive, sums = map(Path, sys.argv[2:])
with locked_output(output) as scratch:
    publish_pair(output, archive, sums, scratch)
"""
        with subprocess.Popen([sys.executable, "-B", "-c", script, str(Path(package.__file__).parent),
                               self.output, self.archive, self.sums], stdin=subprocess.PIPE,
                              stdout=subprocess.PIPE, text=True) as child:
            try:
                self.assertEqual(child.stdout.readline().strip(), "archive published")
                self.candidate(b"contender")
                with self.assertRaises(OSError):
                    self.publish()
            finally:
                child.communicate("\n", timeout=20)
            self.assertEqual(child.returncode, 19)
        self.assertFalse((self.output / "SHA256SUMS").exists())
        self.assertEqual((self.output / self.name).read_bytes(), b"uncommitted")
        # The public CLI must finish recovery even though the retry's build is unusable.
        build = self.base / "stale-build"
        build.mkdir()
        (build / "windows-toolchain-Release.json").write_text(json.dumps({
            "configuration": "Release", "compiler": "MSVC", "architecture": "x64", "runtimeLibrary": "MultiThreadedDLL",
            "triplet": "x64-windows-simplex", "msvcTools": "14.52", "windowsSdk": "10.0",
            "version": (package.REPO / "VERSION").read_text().strip()}))
        (build / "CMakeCache.txt").write_text(f"CMAKE_HOME_DIRECTORY:INTERNAL={package.REPO.as_posix()}\n"
                                              "SIMPLEX_INSTALL_EXAMPLES:BOOL=OFF\nVCPKG_INSTALLED_DIR:PATH=unused\n")
        (build / "windows-build-source.json").write_text('{"sourceRevision":"stale","modifiedCheckout":false}')
        result = subprocess.run([sys.executable, "-B", package.__file__, build, self.output], capture_output=True, text=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Build this source revision", result.stderr)
        self.installed(b"old")
        self.candidate(b"next")
        self.publish()
        self.installed(b"next")

    def test_previous_directory_journal_recovers_into_public_output(self):
        self.candidate(b"original")
        self.publish()
        workspace, = self.base.glob(".simplex-pack-*")
        active = workspace / "active"
        active.mkdir()
        (active / "state.json").write_text(json.dumps({"output": str(self.output.resolve()), "archive": self.name,
                                                      "hadArchive": True, "hadSums": True}))
        (self.output / "SHA256SUMS").replace(active / "old-sums")
        (self.output / self.name).replace(active / "old-archive")
        (self.output / self.name).write_bytes(b"incomplete")
        (active / "next-sums").touch()
        with package.locked_output(self.output):
            self.installed(b"original")
        self.assertFalse(active.exists())

    @unittest.skipUnless(os.name == "nt", "Windows file sharing")
    def test_locked_journal_after_commit_warns_and_retries_cleanup(self):
        self.candidate(b"old")
        self.publish()
        self.candidate(b"committed")
        replace = Path.replace
        errors = StringIO()
        with ExitStack() as handles, redirect_stderr(errors):
            def hold_state(path, target):
                if path.name == "next-sums" and target == self.output / "SHA256SUMS":
                    self.state = path.parent / "state.json"
                    handles.enter_context(self.state.open("rb"))
                return replace(path, target)

            with patch.object(Path, "replace", hold_state):
                self.publish()
            self.installed(b"committed")
            self.assertIn("Warning:", errors.getvalue())
            self.assertIn(str(self.state.parent), errors.getvalue())
            self.assertTrue(self.state.is_file())
            self.candidate(b"newer")
            self.publish()
            self.installed(b"newer")
            self.assertTrue(self.state.is_file())
        # Windows can briefly keep the directory busy after the reader closes.
        deadline = time.monotonic() + 3
        while self.state.exists() and time.monotonic() < deadline:
            with package.locked_output(self.output):
                self.installed(b"newer")
            if self.state.exists():
                time.sleep(0.05)
        self.assertFalse(self.state.exists())


if __name__ == "__main__":
    unittest.main()
