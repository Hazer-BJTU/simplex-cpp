# Build in a local environment

Use a consistent C++ execution context for the worker and its native plugins.
The Linux reference toolchain is GCC 14.3.0 with C++20. A binary built against
a newer host glibc is not automatically portable to older machines; use the
[portable build image](docker.md#portable-release-build) for release artifacts.

## Dependencies

### Windows x64 dependency build

From PowerShell in the checkout, run the following with Git, CMake 3.20+,
Ninja, Python 3, MSVC x64 Build Tools and the Windows SDK installed:

```powershell
.\cmake\windows\prepare.ps1 -DependencyRoot (Join-Path $env:LOCALAPPDATA 'simplex-cpp')
```

Choose a writable, project-specific directory on any drive. Omitting the
argument uses `SIMPLEX_DEPS` if set, otherwise `.local-deps/windows` in the
checkout. The script activates the x64 developer environment and bootstraps
vcpkg at the manifest's pinned commit. Git and vcpkg inherit proxy settings
from the invoking process, including `HTTPS_PROXY` and `HTTP_PROXY`.

The dependency root contains `vcpkg/` (tool and registry), `downloads/`
(source archives and build tools), `binary-cache/` (compiled packages),
`buildtrees/`, `packages/` and `installed/`. The Windows manifest selects
Boost 1.91.0 shared libraries, OpenSSL 3 and nlohmann/json 3.12.0.
The custom triplet builds yaml-cpp 0.9.0 and json-schema-validator 2.4.1
statically with the shared MSVC runtime. The SQLite port supplies the original
3.54.0 amalgamation to the project's existing source checks and FTS5 build.

The script defaults to Debug. To reproduce both configurations of the manual
Windows CI workflow with the same dependency root, run:

```powershell
.\cmake\windows\prepare.ps1 -DependencyRoot (Join-Path $env:LOCALAPPDATA 'simplex-cpp') -Configuration Debug,Release
```

Each configuration tests the SQLite and YAML wrappers, native dependency
linkage, file publication, streaming I/O, cross-process locks and native plugin
loading. Plugin hosts and modules are built in the same configuration. Their
shared runtime DLLs live in the build's `bin/` directory, alongside the test
executables. Bundled plugin DLLs live under `bin/plugins/{llm,tools,loop}/`.
The same baseline exercises pipe-backed child processes, confirmed PowerShell
scripts and interactive ConPTY sessions through the process tool. Run the
baseline from Windows PowerShell 5.1 as in CI. An inherited PowerShell 7
`PSModulePath` can prevent 5.1 from loading `Get-Acl` in the directory tests.
To repeat the process tests with [pinned PowerShell versions](https://github.com/Hazer-BJTU/simplex-cpp/blob/main/.github/ci/README.md#manual-windows-x64-baseline),
run `python -X utf8 cmake/windows/test/check_powershell.py build-windows-msvc-release`.
The terminal suite requires Windows 11 24H2 / Server 2025 (build 26100) or later.
The baseline builds the native CLI, both executables and all bundled plugins.
It relocates a CMake installation and checks both command routes, protocol
inspection, executable-relative assets and orderly console shutdown. Subsequent
runs reuse installed packages. Build products and CTest logs live in
`build-windows-msvc/` for Debug and `build-windows-msvc-release/` for Release.
Use a fresh CMake build tree when changing compilers or dependency roots.

To stage a Release build and inspect its compiled protocol from PowerShell:

```powershell
$stage = Join-Path $PWD 'stage-windows'
cmake --install build-windows-msvc-release --config Release --prefix $stage
& (Join-Path $stage 'bin/simplex.exe') protocol --hash
```

Move the whole installation together. Its `bin/` directory contains the
runtime DLLs, and the worker finds prompts, schemas and plugins beside the
executable. An explicit relative `run --config` path resolves from the caller's
working directory. To check the local Hub against this installation with Node 24,
run the following from the repository root:

```powershell
$env:SIMPLEX_WORKER_BIN = Join-Path $stage 'bin/simplex_worker.exe'
$env:SIMPLEX_E2E_REQUIRED = '1'
npm.cmd --prefix hub ci
npm.cmd --prefix hub run typecheck
npm.cmd --prefix hub run build
node --test hub/test/e2e/local-managed-lifecycle.test.js
python -X utf8 cmake/windows/test/check_powershell.py build-windows-msvc-release --hub-worker $env:SIMPLEX_WORKER_BIN
```

The tests use loopback services and temporary managed allocations. The last
command runs the native matrix and supplies its verified 7.3.0 ZIP to the
Hub test before removing the temporary installation. For a
deployment, provision a private Hub data directory and select the
[local launch profile](../reference/launch-profiles.md#local-worker).

### Linux reference environment

| Dependency | Reference version / requirement |
| --- | --- |
| CMake | 3.20 or newer |
| GCC | 14.3.0 reference toolchain, with `gcc-14` for C and `g++-14` for C++ |
| Boost | 1.91.0, shared `filesystem`, `process`, `program_options`, `unit_test_framework` |
| OpenSSL | Development headers/libraries; released binaries target OpenSSL 3 |
| nlohmann/json | 3.12.0 single header |
| pboettch/json-schema-validator | 2.4.1 static library compiled with PIC against the worker's nlohmann/json header |
| yaml-cpp | 0.9.0 static library compiled with PIC |
| SQLite | 3.54.0 amalgamation, compiled from the pinned C source with FTS5 enabled |
| Test utilities | Python 3, Bash, binutils (`readelf`, `nm`), normal POSIX process tools |

Install the compilers, CMake, Make, OpenSSL development files, Python 3,
`curl`, `wget`, and `tar` with your OS package manager. Distro Boost may be older
than the version required by this project's Asio and Process code. The commands
below install the reference dependencies into private directories.

## Prepare dependencies

Run from a repository checkout. The example assumes `g++-14` and `gcc-14` are the
matching compiler pair. Set `JOBS` to a suitable parallelism level.

```sh
export CC=gcc-14 CXX=g++-14
export JOBS=2
export SIMPLEX_DEPS="$PWD/.local-deps"
mkdir -p "$SIMPLEX_DEPS/src" "$SIMPLEX_DEPS/third-party/include/nlohmann"
curl -fL https://archives.boost.io/release/1.91.0/source/boost_1_91_0.tar.gz \
  -o "$SIMPLEX_DEPS/src/boost.tar.gz"
tar -xzf "$SIMPLEX_DEPS/src/boost.tar.gz" -C "$SIMPLEX_DEPS/src"
(
  cd "$SIMPLEX_DEPS/src/boost_1_91_0"
  ./bootstrap.sh --with-libraries=filesystem,process,program_options,test
  printf 'using gcc : simplex : %s ;\n' "$(command -v g++-14)" > simplex-user-config.jam
  ./b2 --user-config=simplex-user-config.jam toolset=gcc-simplex \
    -j"$JOBS" link=shared runtime-link=shared variant=release \
    --prefix="$SIMPLEX_DEPS/boost" --libdir="$SIMPLEX_DEPS/boost/lib" install
)
curl -fL https://github.com/nlohmann/json/releases/download/v3.12.0/json.hpp \
  -o "$SIMPLEX_DEPS/third-party/include/nlohmann/json.hpp"
bash docker/install-json-schema-validator.sh "$SIMPLEX_DEPS/third-party"
curl -fL https://github.com/jbeder/yaml-cpp/archive/refs/tags/yaml-cpp-0.9.0.tar.gz \
  -o "$SIMPLEX_DEPS/src/yaml-cpp.tar.gz"
tar -xzf "$SIMPLEX_DEPS/src/yaml-cpp.tar.gz" -C "$SIMPLEX_DEPS/src"
cmake -S "$SIMPLEX_DEPS/src/yaml-cpp-yaml-cpp-0.9.0" \
  -B "$SIMPLEX_DEPS/yaml-build" \
  -DCMAKE_BUILD_TYPE=Release -DCMAKE_CXX_COMPILER=g++-14 \
  -DYAML_BUILD_SHARED_LIBS=OFF -DCMAKE_POSITION_INDEPENDENT_CODE=ON \
  -DYAML_CPP_BUILD_TESTS=OFF -DYAML_CPP_BUILD_TOOLS=OFF \
  -DYAML_CPP_BUILD_CONTRIB=OFF -DCMAKE_INSTALL_LIBDIR=libs \
  -DCMAKE_INSTALL_PREFIX="$SIMPLEX_DEPS/third-party"
cmake --build "$SIMPLEX_DEPS/yaml-build" -j"$JOBS"
cmake --install "$SIMPLEX_DEPS/yaml-build"
bash docker/install-sqlite-amalgamation.sh "$SIMPLEX_DEPS/third-party/include/sqlite"
```

The SQLite helper verifies the upstream archive before extracting it. CMake
checks the hashes of `sqlite3.c` and `sqlite3.h` during configuration. The
project expects `include/` and `libs/` beneath `SIMPLEX_THIRDPARTY_DIR`.
Source releases and licenses are recorded in
[third_party/versions](https://github.com/Hazer-BJTU/simplex-cpp/tree/main/third_party/versions).

## Configure, build, test, install

```sh
cmake -S . -B build-local \
  -DCMAKE_BUILD_TYPE=Release \
  -DCMAKE_CXX_COMPILER=g++-14 \
  -DCMAKE_PREFIX_PATH="$SIMPLEX_DEPS/boost" \
  -DSIMPLEX_THIRDPARTY_DIR="$SIMPLEX_DEPS/third-party" \
  -DCMAKE_INSTALL_PREFIX="$PWD/install-local"
cmake --build build-local -j"$JOBS"
ctest --test-dir build-local --output-on-failure --no-tests=error --timeout 120
cmake --install build-local --strip
export LD_LIBRARY_PATH="$SIMPLEX_DEPS/boost/lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
./install-local/bin/simplex run --help
```

The local installation loads Boost from the private library directory. Keep
`LD_LIBRARY_PATH` set when running the worker or starting a Hub that launches it.

For a distributable installation, use the [portable release build](docker.md#portable-release-build),
which bundles the required runtime libraries. Copying only the local executable
does not produce a self-contained worker.

Release defaults to `SIMPLEX_RELEASE_OPTIMIZATION=-Os`. Set it to `-O3` to trade
size for a different optimization policy. `SIMPLEX_ENABLE_LTO=ON` enables
whole-project Release LTO when supported. The glibc release enables it. The
musl release uses target-specific LTO settings.
Use a separate build directory when changing the compiler or dependency context.

To build the Hub, use Node.js 22.18+ and npm in `hub/`. Run
`npm ci --ignore-scripts`, `npm run build`, `npm run typecheck`, and `npm test`.
`npm run build:release` also emits the installed server JavaScript.
