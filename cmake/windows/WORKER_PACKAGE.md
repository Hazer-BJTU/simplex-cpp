# Simplex Windows x64 worker

This package targets native x64 Windows. The validation host is Windows Server
2025. Interactive process tools require Windows 11 24H2 or Windows Server 2025
(build 26100 or newer) with the required ConPTY functions available.

Install the Microsoft Visual C++ v14 Redistributable for x64 at least as recent
as the build tools listed in `BUILD-INFO.json`. Use Microsoft's supported
[x64 runtime download](https://learn.microsoft.com/en-us/cpp/windows/latest-supported-vc-redist/).

By default, `run_command` prefers stable x64 PowerShell 7.x (7.3 or newer)
from Program Files or the worker account's Microsoft PowerShell MSIX package.
Windows PowerShell 5.1 is the fallback. No separate PowerShell download is
required. To force 5.1 or require 7.x, set `config.windows_shell.mode` to
`powershell` or `pwsh` in `bin/schemas/process/run_command.yaml` and restart
the worker.

Use an MSI or ZIP install for Hub-managed workers. MSIX PowerShell can
escape the Windows Job that supervises the worker and its children. Workers
in a Job exclude MSIX, including explicit paths. For a ZIP install, set
`mode: pwsh` and `executable` to the absolute path of the extracted `pwsh.exe`.
A standalone worker outside a Job can resolve the current account's MSIX
package directly. Leave `executable` unset because the entry on PATH can be
an app execution alias. Restart after a package update to pick up the new path.

TLS clients use OpenSSL with certificates from Windows ROOT by default.
Only HTTPS and WSS connections use these settings. A worker configured with a
WSS Hub validates its local trust configuration before starting its reconnect loop.
Set `SSL_CERT_FILE` to a PEM bundle or `SSL_CERT_DIR` to a hashed CA directory
to select deployment-specific trust anchors. Explicit settings take precedence
over ROOT. OpenSSL performs certificate and hostname verification; see its
[Windows trust store provider](https://docs.openssl.org/3.6/man7/OSSL_STORE-winstore/)
for the supported certificate properties.

Compare `(Get-FileHash -Algorithm SHA256 .\<archive>.tar.gz).Hash` with the
entry in the accompanying `SHA256SUMS`. Extract the entire archive using
`tar.exe -xzf .\<archive>.tar.gz`. From the extracted directory, run:

```powershell
.\bin\simplex.exe --version
.\bin\simplex.exe run --help
.\bin\simplex.exe manage --help
```

The worker loads its DLLs, plugins, schemas and prompts relative to its
executable. Keep the tree together when moving it. Supply an absolute path
to `bin\simplex_worker.exe` as the Hub's `--worker-bin` for a native local
session. Put writable session data outside this installation.

`BUILD-INFO.json` records the source revision, Release configuration, compiler
and MSVC tools, Windows SDK, shared CRT, C++ standard, CMake generator and
the pinned vcpkg triplet, baseline and dependency versions. Use that revision's
Windows workflow and identical build settings for native plugins. License
notices accompany this package in `LICENSE` and `third_party_licenses/`.
The packager takes this guide and the repository's license notices from the
recorded Git revision. It rechecks checkout changes when staging the CMake
resources and preserves a dirty build's `modifiedCheckout` flag.
