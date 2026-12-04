"""Regression tests for Windows package provenance and publishing the public file pair."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

# The release build records checkout cleanliness after running CTest.
sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import package_worker as package


class SourceProvenance(unittest.TestCase):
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
                local_stage = repo / "stage-windows-test"
                local_stage.mkdir()
                (local_stage / "temporary-output").touch()
                self.assertFalse(package.package_source(build, local_stage)["modifiedCheckout"])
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

    @unittest.skipUnless(os.name == "nt", "Windows file sharing")
    def test_locked_manifest_preserves_previous_pair(self):
        self.candidate(b"old")
        package.publish_pair(self.output, self.archive, self.sums)
        self.candidate(b"new")
        with (self.output / "SHA256SUMS").open("rb"), self.assertRaises(PermissionError):
            package.publish_pair(self.output, self.archive, self.sums)
        self.installed(b"old")

    def test_manifest_failure_rolls_back_and_preserves_other_outputs(self):
        unrelated = self.output / "retain.txt"
        unrelated.write_bytes(b"retain")
        self.candidate(b"old")
        package.publish_pair(self.output, self.archive, self.sums)
        replace = Path.replace

        def fail_manifest(path, destination):
            if path.name == "next-sums" and destination == self.output / "SHA256SUMS":
                self.assertEqual((self.output / self.name).read_bytes(), b"new")
                raise OSError("manifest publication interrupted")
            return replace(path, destination)

        self.candidate(b"new")
        with patch.object(Path, "replace", fail_manifest), self.assertRaisesRegex(OSError, "interrupted"):
            package.publish_pair(self.output, self.archive, self.sums)
        self.installed(b"old")
        self.assertEqual(unrelated.read_bytes(), b"retain")
        self.candidate(b"retry")
        package.publish_pair(self.output, self.archive, self.sums)
        self.installed(b"retry")

    def test_recovery_after_publisher_exit(self):
        self.candidate(b"old")
        package.publish_pair(self.output, self.archive, self.sums)
        self.candidate(b"uncommitted")
        script = """import os, sys
from pathlib import Path
sys.path.insert(0, sys.argv[1])
from package_worker import publish_pair
replace = Path.replace
def interrupt(source, target):
    if source.name == 'next-sums':
        print('archive published', flush=True)
        sys.stdin.readline()
        os._exit(19)
    return replace(source, target)
Path.replace = interrupt
publish_pair(*map(Path, sys.argv[2:]))
"""
        with subprocess.Popen([sys.executable, "-B", "-c", script, str(Path(package.__file__).parent),
                               self.output, self.archive, self.sums], stdin=subprocess.PIPE,
                              stdout=subprocess.PIPE, text=True) as child:
            try:
                self.assertEqual(child.stdout.readline().strip(), "archive published")
                self.candidate(b"contender")
                with self.assertRaises(OSError):
                    package.publish_pair(self.output, self.archive, self.sums)
            finally:
                child.communicate("\n", timeout=20)
            self.assertEqual(child.returncode, 19)
        self.assertFalse((self.output / "SHA256SUMS").exists())
        self.candidate(b"next")
        replace = Path.replace

        def check_recovered(path, target):
            if path == self.sums:
                self.installed(b"old")
            return replace(path, target)

        with patch.object(Path, "replace", check_recovered):
            package.publish_pair(self.output, self.archive, self.sums)
        self.installed(b"next")


if __name__ == "__main__":
    unittest.main()
