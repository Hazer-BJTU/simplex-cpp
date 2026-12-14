# Installation

Install the Hub on the machine that serves the browser panel. Install the worker
where it will run. For a local deployment, install both on the same host.

## Requirements

The Hub requires Node.js 22.18 or newer and npm. Choose a stable release that
contains a worker archive for your host. [GitHub Releases](https://github.com/Hazer-BJTU/simplex-cpp/releases)

| Platform | When to use it |
| --- | --- |
| `linux-amd64-standard` | The host has glibc 2.34 or newer, OpenSSL 3 libraries, and `ldd`. |
| `linux-amd64-bundled` | Use the bundled musl loader, OpenSSL, and runtime libraries. The launcher uses `dirname` and `readlink`. |
| `windows-amd64` | Use x64 Windows, x64 Node.js and the Microsoft Visual C++ v14 x64 Redistributable. Look for the archive ending in `-windows-x86_64-msvc.tar.gz`. |

Both Linux packages require Bash and util-linux `flock`. On Windows, install
the x64 redistributable at least as recent as the MSVC tools recorded in the
archive's `BUILD-INFO.json`. The default Windows `run_command` configuration
prefers stable x64 PowerShell 7.x (7.3 or newer) and falls back to Windows
PowerShell 5.1. Use an MSI or ZIP installation of PowerShell 7 for
[Hub-managed workers](../reference/worker-settings.md#choose-powershell-for-windows-commands).
Interactive terminal sessions (`tty: true`) require Windows
11 24H2 or Windows Server 2025 (build 26100 or newer) with the required
ConPTY functions. [Microsoft runtime download](https://learn.microsoft.com/en-us/cpp/windows/latest-supported-vc-redist/)

## Install the Hub and worker

For [computer use](../deployment/computer-use.md#check-both-installations),
check both builds before installing. The published v1.4.2 worker can start
without registering the desktop declarations. The guide includes source
build instructions and a first-run catalogue check.

### Linux

```sh
npm install -g @hazer-bjtu/simplex-hub
simplex-hub install-worker --platform linux-amd64-standard --update-path
```

Use `--platform linux-amd64-bundled` for the bundled package. The installer
downloads the latest stable worker from GitHub Releases, verifies its checksum,
and installs it under `~/.simplex/worker`. The `--update-path` option adds its
`bin` directory to your Bash PATH via `~/.bashrc`. Open a new Bash shell and verify:

```sh
simplex-hub --version
simplex --version
```

### Windows

When the latest stable release includes the Windows archive, install it from PowerShell.

```powershell
npm.cmd install -g @hazer-bjtu/simplex-hub
simplex-hub.cmd install-worker --platform windows-amd64 --update-path
```

To select a specific release, install `@hazer-bjtu/simplex-hub@X.Y.Z` and
pass its tag as `--version vX.Y.Z` to `install-worker`. The installer checks
the download against the release's `SHA256SUMS` and installs it under
`%USERPROFILE%\.simplex\worker` by default. The `--update-path` option adds
its `bin` directory to your user PATH. Check both executables in a new PowerShell window.

```powershell
simplex-hub.cmd --version
simplex.exe --version
```

After an interrupted Windows installation, retry the same directory with
the current Hub CLI. If recovery reports a conflict, keep the live worker,
backup and journal in place and inspect the paths printed by the installer.

### Upgrades and custom directories

Use `--version vX.Y.Z` to select a stable release or `--directory DIR` to
choose the installation root. Before upgrading, stop workers that use this
installation. Upgrades replace the installation tree, so keep session data and
custom files elsewhere. See `simplex-hub install-worker --help` for other options.

## Manual worker download

Download your chosen archive and its release's `SHA256SUMS` into an empty
directory. The manifest lists the digest and filename of each downloadable
archive. [GitHub Releases](https://github.com/Hazer-BJTU/simplex-cpp/releases/latest)

On Linux, choose the filename ending in `-glibc2.34.tar.gz` for standard
or `-musl.tar.gz` for bundled. Set `archive` to the exact filename you downloaded.

```sh
archive=simplex-worker-vX.Y.Z-linux-x86_64-glibc2.34.tar.gz
sha256sum --check --ignore-missing SHA256SUMS && tar -xzf "$archive"
export PATH="$PWD/${archive%.tar.gz}/bin:$PATH"
simplex --version
```

On Windows, verify and extract the archive in PowerShell. Replace `vX.Y.Z` with its tag.

```powershell
$archive = Get-Item -LiteralPath '.\simplex-worker-vX.Y.Z-windows-x86_64-msvc.tar.gz'
$hash = (Get-FileHash -LiteralPath $archive.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
if ("$hash  $($archive.Name)" -cnotin (Get-Content -LiteralPath '.\SHA256SUMS')) {
    throw 'Worker checksum does not match SHA256SUMS'
}
tar.exe -xzf $archive.FullName
if ($LASTEXITCODE) { throw 'Worker extraction failed' }
$root = $archive.Name -replace '\.tar\.gz$', ''
$bin = (Resolve-Path -LiteralPath ".\$root\bin").Path
$env:Path = "$bin;$env:Path"
simplex.exe --version
```

This sets PATH for the current PowerShell session. The archive's `README.md`
describes the packaged DLLs, TLS trust settings and plugin build environment.

Keep the extracted directory intact. For a source build, see
[Build locally](../building/local.md) or [Build with Docker](../building/docker.md).

## Start the Hub

Follow [Deploy the Hub and a worker](../deployment/hub.md) to configure a model,
start the service, and create your first session.
