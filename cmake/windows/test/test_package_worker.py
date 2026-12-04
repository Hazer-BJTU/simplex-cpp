"""Regression tests for Windows publication of the archive and checksum pair."""
import hashlib
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import package_worker as package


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
        with subprocess.Popen([sys.executable, "-c", script, str(Path(package.__file__).parent),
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
