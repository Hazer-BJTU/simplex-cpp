"""Exercise the worker's client TLS context in fresh processes with isolated CA settings."""
import os
from pathlib import Path
import ssl
import subprocess
import sys
import tempfile

probe = sys.argv[1]
env = {k: v for k, v in os.environ.items() if k.upper() not in {"SSL_CERT_FILE", "SSL_CERT_DIR"}}


def verify(pem, **overrides):
    return subprocess.run([probe], input=pem, text=True, capture_output=True, timeout=10, env=env | overrides)


roots = {}
for der, kind, trust in ssl.enum_certificates("ROOT"):
    if kind != "x509_asn" or (trust is not True and "1.3.6.1.5.5.7.3.1" not in trust):
        continue
    pem = ssl.DER_cert_to_PEM_cert(der)
    result = verify(pem)
    if result.returncode == 0:
        roots[result.stdout.strip()] = pem
        if len(roots) == 2:
            break
assert len(roots) == 2, "Expected two verifiable trusted ROOT subjects on the Windows test host"
(name, chosen), (_, other) = roots.items()
with tempfile.TemporaryDirectory(prefix="Simplex TLS ") as scratch:
    directory = Path(scratch) / "trusted 🐈"
    directory.mkdir()
    bundle = directory / (name + ".0")
    bundle.write_text(chosen, encoding="ascii")
    for settings in [{"SSL_CERT_FILE": str(bundle)}, {"SSL_CERT_DIR": str(directory)}]:
        trusted = verify(chosen, **settings)
        assert trusted.returncode == 0, (settings, trusted.stderr)
        refused = verify(other, **settings)
        assert refused.returncode == 1, (settings, refused.stderr)
    other_dir = Path(scratch) / "second"
    other_dir.mkdir()
    (other_dir / "00000000.0").write_text(other, encoding="ascii")
    list_setting = {"SSL_CERT_DIR": str(other_dir) + ";" + str(directory)}
    assert verify(chosen, **list_setting).returncode == 0
    assert verify(other, **list_setting).returncode == 1, "A file with the wrong subject hash became trusted"
    invalid = verify(other, SSL_CERT_FILE=str(directory / "absent.pem"))
    assert invalid.returncode == 2 and "SSL_CERT_FILE" in invalid.stderr, invalid
    encrypted = subprocess.run([probe, "connect"], text=True, capture_output=True, timeout=10,
                               env=env | {"SSL_CERT_FILE": str(directory / "absent.pem")})
    assert encrypted.returncode == 2 and "SSL_CERT_FILE" in encrypted.stderr, encrypted
