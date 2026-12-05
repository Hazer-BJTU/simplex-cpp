# docker — the containerized build context

Two images implement the "same execution context" strategy
(`docs/abi-context.md`) as something you can actually run: host
executables and dlopened plugin modules built by one compiler, one Boost,
one configure — inside one container.

| File | Image | Role |
| --- | --- | --- |
| `Dockerfile.build-base` | `…/build-base` | The toolchain base: build/test dependencies including SQLite's amalgamation, **no project sources**. Built rarely, published to ghcr, cached hard. |
| `Dockerfile.build-context` | `simplex-cpp-build` | `FROM` the base; `COPY`s the tree and runs one configure + build + full ctest. Rebuilt per tree change. |
| `Dockerfile.build-portable` | `…/build-portable` | Same role as `build-base`, different goal: artifacts that **run on other machines**. See [Which base to use](#which-base-to-use). |
| `Dockerfile.test-context` | `simplex-cpp-tools-test` | `FROM` the portable base; one configure + Debug build, then it **stays** — the hand-over image for driving the live agent loop (`tools/example/deepseek_chat.cpp`) in a disposable container. See [The manual-test image](#the-manual-test-image). |
| `Dockerfile.hub-test` | `simplex-hub-test` | The same idea for the Node hub: the worker, the panel and the hub's dependencies in one disposable container, whose entrypoint **starts the hub**. See [The hub test image](#the-hub-test-image). |
| `portability_floor.cmake` | — | The ctest that keeps `build-portable` honest: asserts no artifact requires a newer glibc than the release targets. |
| `../cmake/SimplexRelease.cmake` | — | The release install rules: what a staged tree contains and the `$ORIGIN` RPATHs that make it load its own bundled runtime. See [Building a release](#building-a-release). |

## Which base to use

`build-base` and `build-portable` are both toolchain bases and they are not
interchangeable:

| | `build-base` | `build-portable` |
| --- | --- | --- |
| Distro | Debian 13 (via `gcc:14.3.0`) | AlmaLinux 9 |
| glibc floor | **2.41** | **2.34** |
| Artifacts run on | Ubuntu 25.04+, Debian 13+, Fedora 42+ | RHEL/Alma/Rocky 9+, Ubuntu 22.04+, Debian 12+ |
| GCC | 14.3.0, from the upstream image | 14.3.0, downloaded from a pinned image |
| OpenSSL | Debian 13's | AlmaLinux 9's 3.5.x |
| Build time | minutes | download plus Boost/yaml-cpp builds |
| Use for | CI, local dev, in-container testing | **binary releases** |

The single fact behind that table: **glibc is backward- but not
forward-compatible.** A binary that references `GLIBC_2.41` symbols fails at
load time on anything older, and the floor is decided by the glibc the image
was built against — not by anything in the source. So the reach of a release
is set by choosing a base image, and `build-base`, descending from
`gcc:14.3.0`, happens to sit on the newest Debian there is. Fine for CI;
unusable for distribution.

Both are kept because they are two different execution contexts, and a
toolchain-shaped regression that only shows up on one glibc/libstdc++
generation is then caught by whichever job sees it.

Why 2.34 and not lower: AlmaLinux **8** (glibc 2.28) reaches further and is
the manylinux_2_28 baseline, but only ships OpenSSL 1.1.1 — EOL since 2023,
and linking it stamps a `libssl.so.1.1` SONAME that no current distro
provides, so compatibility breaks at the other end. Reaching 2.28 means
building OpenSSL from source as well; 2.34 gets a supported system OpenSSL for
free. The `manylinux` images themselves were rejected for a different reason:
7× the size of an `almalinux` base, and the excess is CPython versions and
`auditwheel`, neither of which a C++ tree consumes.

### Two things this image deliberately does not do

**It does not use `gcc-toolset-14`.** AlmaLinux 9 packages GCC 14.2.1 as an
SCL. It is not used
because (a) the plugin admission fingerprint hashes the *complete* compiler
version, so 14.2.1 would make this image a different execution context from
`build-base`'s `GNU-14.3.0` for no reason, and (b) `gcc-toolset` links new C++
symbols in statically from `libstdc++_nonshared.a`, leaving artifacts
dependent on the *host's* old `libstdc++.so.6`. Ordinary programs never
notice; this tree passes C++ types across `dlopen` boundaries and compares
typeinfo identity, which is exactly where duplicated library internals bite.
The downloaded toolchain contains a complete standalone `libstdc++.so.6`
to ship instead.

**It does not statically link libstdc++.** `-static-libstdc++` is the usual
answer to "my binary needs a newer libstdc++ than the target has", and it is
wrong here for the same reason: host and plugin would each get a private copy
of the vtables and typeinfo, and cross-DSO RTTI and exception propagation stop
working. Ship the `.so`, do not embed it. The image collects what a release
needs to carry in **`/opt/simplex-runtime`** (`libstdc++.so.6`,
`libgcc_s.so.1`, `libboost_*.so*`), so the release step is a copy rather than
a hunt, and the dependency set is recorded in the image instead of in
someone's notes.

### The portability floor test

`portability_floor.cmake` is registered as the `portability_floor` ctest when
`-DSIMPLEX_GLIBC_FLOOR=<version>` is set (off by default — the local WSL build
and `build-base` both sit far above any release floor, and failing them over it
would be noise). `SIMPLEX_STRICT_NEEDED` needs a staged tree to mean anything,
so the release command line is the only sensible way to run it:

```bash
cmake -S . -B build -DCMAKE_BUILD_TYPE=Release \
    -DSIMPLEX_THIRDPARTY_DIR=/opt/simplex-thirdparty \
    -DSIMPLEX_BUNDLE_RUNTIME=/opt/simplex-runtime \
    -DCMAKE_INSTALL_PREFIX="$PWD/stage" \
    -DSIMPLEX_GLIBC_FLOOR=2.34 -DSIMPLEX_OPENSSL_FLOOR=3.0.0 \
    -DSIMPLEX_STRICT_NEEDED=ON -DSIMPLEX_STAGING_DIR="$PWD/stage"
cmake --build build -j4 && cmake --install build --strip
ctest --test-dir build -R portability_floor
```

It scans every ELF in the build tree **and in the staging tree** with `readelf`
and fails if any references a glibc symbol version above the floor, naming the
offending symbols — the fix depends on which call pulled the node in. The
staging tree is scanned too, not instead: it holds the bundled runtime, which
appears nowhere in the build tree and breaks the release just as thoroughly if it
needs a newer glibc than the release claims.

`SIMPLEX_OPENSSL_FLOOR` closes the gap a SONAME allowlist cannot: OpenSSL 3
versions its symbols per *minor* release, so an API added in 3.2 binds
`OPENSSL_3.2.0` while `DT_NEEDED` still reads exactly `libssl.so.3`. Building
against the image's 3.5 against a target that ships 3.0.2 fails at load, and only
a version-node check sees it.

`SIMPLEX_STRICT_NEEDED=ON` additionally asserts every `DT_NEEDED` is either
provided by any glibc host, a documented external requirement (OpenSSL 3), or
**present in the staging tree** — the only place where "this library exists" and
"this library ships" are the same statement. Identity is taken from `DT_SONAME`,
because that is what `DT_NEEDED` records. Without `SIMPLEX_STAGING_DIR` the check
refuses to run rather than falling back to the build tree: a weaker check
answering to the name `STRICT_NEEDED` is worse than no check, since it reports
green for a property it never tested.

One named exemption from the glibc floor, `_dl_find_object@GLIBC_2.35`. A
distribution can provide a symbol under a node newer than its glibc version by
backporting it under the upstream name — the RHEL 9 family and Amazon Linux 2023
both define `_dl_find_object@@GLIBC_2.35` on top of glibc 2.34, and Ubuntu 22.04
(2.35) and Debian 12 (2.36) have it natively. GCC 14's `libgcc_s.so.1` references
it, because whether libgcc takes the fast unwind path is decided by the headers
of the system GCC was *built* on — this image — and the reference then ships with
the bundled runtime. It is exempted by name rather than by version, it applies
only inside the staging tree (so the project's own libraries, which are scanned
twice, cannot hide behind it), and the count is printed on every run, including
passing ones.

It catches a real and otherwise-invisible class of regression, e.g. the local
Ubuntu 24.04 build requires `__isoc23_strtoll@GLIBC_2.38` — a *header-driven
redirect*, not a source-level choice: building against glibc ≥ 2.38 headers
silently rewrites `strtoll` to its C23-conformant alias. Nothing about the
build fails, and the artifact simply will not load on AlmaLinux 9. Only an
older base image fixes it, which is what this one is.

What it does **not** prove: that the release runs. Symbol versions are
necessary, not sufficient — kernel requirements and runtime behaviour are out
of scope. That half is the `staged-runtime` CI job, which takes the same
artifacts to a stock Ubuntu 22.04 and a stock AlmaLinux 9 and runs the whole
suite there, with `ldd -r` asserting on the way in that `libstdc++` and
`libgcc_s` resolve from the release rather than from the host. This script is the
cheap gate that runs on every commit; that job is the expensive one that runs
once per build.

The build context for both is the **repository root** (the root
`.dockerignore` governs `COPY . .`); invoke them as:

```bash
docker build -f docker/Dockerfile.build-base  -t <base-tag> .
docker build -f docker/Dockerfile.build-context -t <ctx-tag> .
```

## Building a release

Inside `build-portable`, one configure produces both the tested tree and the
release. `SIMPLEX_BUNDLE_RUNTIME` is what turns the second into a self-contained
one; left empty (the default), a dev build installs nothing extra and picks its
runtime up from the system.

```bash
cmake -S . -B build -DCMAKE_BUILD_TYPE=Release \
    -DSIMPLEX_THIRDPARTY_DIR=/opt/simplex-thirdparty \
    -DSIMPLEX_BUNDLE_RUNTIME=/opt/simplex-runtime \
    -DCMAKE_INSTALL_PREFIX=/out/stage \
    -DSIMPLEX_GLIBC_FLOOR=2.34 -DSIMPLEX_OPENSSL_FLOOR=3.0.0 \
    -DSIMPLEX_STRICT_NEEDED=ON -DSIMPLEX_STAGING_DIR=/out/stage
cmake --build build -j4
cmake --install build --strip
```

Release builds use `-Os` by default. Use
`-DSIMPLEX_RELEASE_OPTIMIZATION=-O3` to restore the previous optimization
level. `-DSIMPLEX_ENABLE_LTO=ON` enables whole-project link-time optimization
for Release builds. The tagged worker release workflow enables it explicitly;
the CMake option stays off by default for local builds because it changes link
time and peak memory use. A few large libraries retain their existing
target-local LTO setting even when this option is off. `--strip` applies only
to installed project ELF files; the build tree keeps symbols for tests and
debugging.

`cmake --install` produces the release tree:

```text
stage/
├── bin/                  simplex and simplex_worker
│   ├── schemas/process/  the process tools' YAML declarations plus the
│   │                     set's skill.yaml (how the five fit together)
│   ├── schemas/reading/  read_text.yaml and the reading skill.yaml
│   ├── schemas/editing/  str_replace_edit.yaml and the editing skill.yaml
│   └── plugins/llm/      libllm_openai.so, libllm_deepseek.so, libllm_qwen.so
└── lib/                  the project's shared libraries
                          plus libstdc++.so.6, libgcc_s.so.1, libboost_*.so*
```

Three properties make that tree loadable on a machine that is not this one, and
all three are decided in `cmake/SimplexRelease.cmake` rather than here:

- **The release set is derived, not enumerated.** Every non-`INTERFACE` target
  outside a `test/` or `example/` directory is installed. An explicit list rots quietly: a new
  module ships nothing until someone remembers to add a line, and nothing fails
  in the meantime.
- **Examples stay in the build tree.** Release installs omit manual demos by
  default. `-DSIMPLEX_INSTALL_EXAMPLES=ON` retains them for a manual-test image.
- **Release symbols are stripped.** `cmake --install build --strip` removes
  local symbol tables from installed project binaries and shared libraries;
  the build tree retains symbols for tests and debugging.
- **`$ORIGIN`-relative RPATHs.** `bin/` gets `$ORIGIN/../lib`, `lib/` gets
  `$ORIGIN` (so a bundled Boost finds the bundled libstdc++ beside it), and each
  plugin gets `$ORIGIN/…/lib` with the count taken from its own directory, so
  moving a plugin's output directory moves its install location with it. Without
  RPATH the bundled runtime may as well not be there: the loader never looks
  beside an executable, so the release would resolve `libstdc++.so.6` from the
  host — silently, because every host has one.
- **`lib/`, not `lib64/`.** One bundle layout whether the builder was
  RHEL-family or Debian; the tarball structure and every `$ORIGIN` above depend
  on it, and nothing about a bundle whose libraries are found `$ORIGIN`-relative
  benefits from the split.

The bundled runtime is installed, never linked against: `install(DIRECTORY)`
copies `/opt/simplex-runtime` preserving each versioned `.so` and its `lib*.so*`
symlink together (one without the other is a dangling link, i.e. the same failure
as shipping nothing), and skipping the `*-gdb.py` pretty-printer — it matches
`*.so*` by name and would put a Python file in a release `lib/` that gdb would
then auto-load from a path the release does not control.

Both CI stages consume exactly this tree. `portable-release` installs into
`$PWD/stage` and the floor test judges "shipped by us" from it; `staged-runtime`
unpacks the same build and stage on stock Ubuntu 22.04 and AlmaLinux 9 and runs
the full suite there. CI also packages the untouched stage with
`docker/package-worker-release.sh` and checks the downloadable archive on both
target systems. The tag release workflow repeats the portable Release build
with LTO and tests the archive on both targets. It assembles the glibc, musl
and Windows workers and the PTC source archive with one `SHA256SUMS`. The
matching Hub npm tarball and Windows archive pass a clean Server Core install
before draft preparation. See the [release CI guide](../.github/ci/README.md#windows-in-a-tagged-release)
and the [standard Linux package instructions](WORKER_RELEASE.md).


| Piece | Version | Where | Notes |
| --- | --- | --- | --- |
| gcc (g++ included) | **14.3.0**, point-pinned + digest | `FROM gcc:14.3.0@sha256:…` | The admission fingerprint hashes the *complete* compiler version, so a moving tag (`gcc:14`) would drift the toolchain identity across image rebuilds; the digest guards against the point tag itself being re-pushed. The image also aliases `/usr/local/bin/g++-14 → g++` (see below). Bump the tag ⇒ update digest + `simplex.build.gcc` LABEL, retag, republish. |
| CMake | 3.31 (apt) | PATH | Tree requires ≥ 3.20. |
| OpenSSL dev | distro version | apt `libssl-dev` | For the asio SSL runtime; no pin by design (`third_party/versions/README.md`). |
| binutils (nm/readelf) | from the gcc base image | PATH | Needed by the `llm_plugin_boundary_hygiene` ctest. |
| Boost | 1.91.0 **shared** | `/usr/local` | Built with exactly `filesystem` + `process` + `program_options` + `test` (= unit_test_framework): headers, `libboost_*.so.1.91.0`, and the CMake config package under `/usr/local/lib/cmake/Boost-1.91.0` — `find_package(Boost)` needs no `BOOST_ROOT`. |
| nlohmann/json | 3.12.0 (single header) | `/opt/simplex-thirdparty/include/nlohmann/json.hpp` | |
| json-schema-validator | 2.4.1, static PIC | `/opt/simplex-thirdparty/libs/libnlohmann_json_schema_validator.a` | Built separately with each image's compiler against the bundled nlohmann/json header. |
| yaml-cpp | 0.9.0, static **PIC** | `/opt/simplex-thirdparty/libs/libyaml-cpp.a` | PIC because it reaches MODULE plugin `.so`s through `simplex_thirdparty_iface`. |

`/opt/simplex-thirdparty` mirrors the tree's `third_party/{include,libs}`
layout, so the tree consumes it unchanged via
`-DSIMPLEX_THIRDPARTY_DIR=/opt/simplex-thirdparty`. Version pins follow
`third_party/versions/*.md` — that directory stays the single source of
truth; when a version moves, both this image and the records move with it.

Deliberately **absent**: source code and dependencies unused by the current
modules. The `process` module uses Boost.Process.

Recorded versions are inspectable: `docker inspect <image>` → LABELs
(`simplex.build.*`).

## The manual-test image

`Dockerfile.build-context` answers "does the tree build and pass its suite in
the reference context". `Dockerfile.test-context` answers the next question —
"and does the agent loop actually work against a live provider, with real
tools behind it" — which no suite can assert its way through, because it needs
an API key and a human answering confirmation prompts.

It builds `FROM` the **portable** base (the toolchain image this machine has:
AlmaLinux 9, GCC 14.3.0, Boost 1.91.0) and leaves the sources at `/src`, a
complete Debug build at `/src/build`, and the staged release at `/src/stage`,
so nothing needs configuring inside the container:

```bash
docker build -f docker/Dockerfile.test-context -t simplex-cpp-tools-test .

# the demo: real providers, real tools, confirmed at the terminal
docker run -it --rm -e DEEPSEEK_API_KEY=sk-... simplex-cpp-tools-test

# the offline half — catalogue only, no key, no child process
docker run --rm simplex-cpp-tools-test \
    /src/build/bin/tools_deepseek_chat --tools
```

The default `CMD` prints a short how-to (from `test-context-notes.sh`) and
drops to a shell. The suite runs during the build (`--build-arg RUN_TESTS=0`
skips it); re-running it inside the container also runs `process_destructive`,
which keys on `/.dockerenv` — the test's own rule, documented in
`process/test/CMakeLists.txt`.

The image is Debug on purpose — assertions and symbols are what a manual
session wants — and it keeps the source tree on purpose too: the process
tools' declarations AND the set's `skill.yaml` resolve to the path the build
baked in (`tools/intrinsic/toolsets/process/schemas`), which is the dev tree's
answer. The staged `/src/stage` tree carries them the way a release does
(`bin/schemas/process`); reading and editing use the same layout under
`bin/schemas/reading` and `bin/schemas/editing`. All three lookup paths can be
exercised side by side.
`--tools` and `--skill` in the demo print both halves of what the model is
given, without an API key and without starting a child.

## The hub test image

`Dockerfile.test-context` is for driving the agent loop from a terminal.
`Dockerfile.hub-test` is the same idea for the Node hub (`hub/`): the worker, the
panel and the hub's own dependencies in one disposable container — except that
its entrypoint starts the hub rather than dropping to a shell, because the thing
being handed over is a service a browser connects to.

```bash
docker build -f docker/Dockerfile.hub-test -t simplex-hub-test .

# mock provider, no API key: create a session with the "mock" profile
docker run --rm --init -p 127.0.0.1:8800:8800 simplex-hub-test
# → open http://127.0.0.1:8800/?token=simplex-hub-dev

# with a real provider as well (a session chooses per session)
docker run --rm --init -p 127.0.0.1:8800:8800 \
    -e DEEPSEEK_API_KEY=sk-... simplex-hub-test

# keep sessions across containers, or poke at the tree by hand
docker run --rm --init -p 127.0.0.1:8800:8800 -v simplex-hub-data:/data simplex-hub-test
docker run -it --rm simplex-hub-test bash
```

Why it exists, rather than "run `npm start`": a session can propose arbitrary
commands through the intrinsic process toolset and, once confirmed, they execute
wherever the worker runs. Doing that from a terminal on the development machine
is how the tooling is normally exercised, and `core/README.md` already says to
do it "inside a disposable container when testing process tools". The hub makes
that easier to forget — it looks like a web app — so the container is the
documented way to drive it by hand.

The image holds no host mounts, no privileged mode and no docker socket: what a
session deletes is a container, and removing the container removes it. It is a
blast-radius reduction, not a security boundary, and mounting a host path in
gives that up for that path. `--init` is not decoration either — the hub spawns
workers, workers spawn the commands a session runs, and Docker's init is what
reaps a grandchild that outlives its parent.

Two details it inherits from the manual-test image on purpose: it builds on the
**portable** base so in-container behaviour matches the shipped binaries, and it
builds the worker **Debug**, because assertions and stack frames are what a
hand-driven session wants. The worker is built, not staged: the hub is pointed at
`/src/build/bin/simplex run`. The staged release layout is CI's `hub-e2e`
job's subject, not this image's.

## Using it

### Local debug (before the base is on ghcr)

```bash
# 1) build the base under a local tag
docker build -f docker/Dockerfile.build-base -t simplex-build-base:local .

# 2) build the tree image FROM that base (BASE_IMAGE defaults to the
#    published registry tag, so local debugging overrides it)
docker build -f docker/Dockerfile.build-context \
    --build-arg BASE_IMAGE=simplex-build-base:local \
    -t simplex-cpp-build:local .

# 3) the build layer already ran the full ctest; the image CMD re-runs it
#    against the baked-in build tree:
docker run --rm simplex-cpp-build:local
#    to poke at the artifacts instead:
docker run --rm -it --entrypoint bash simplex-cpp-build:local
#    or extract the whole build tree:
docker run --rm simplex-cpp-build:local tar C /src/build -cf - . | tar C build-image -xf -
```

### Publishing the base to ghcr (manual)

`Dockerfile.build-base` provisions SQLite 3.54.0 into
`/opt/simplex-thirdparty/include/sqlite`, verifies the archive SHA3-256, and
includes its public-domain notice. The project compiles it with its own CMake
options; the image does not supply a prebuilt SQLite library. Both `gcc-14` and
`g++-14` resolve to the pinned GCC 14.3.0 toolchain. Full dependency builds use
`JOBS=1` by default; increase `--build-arg JOBS=N` only within host resources.

For an incremental dependency update, pass
`--build-arg PROVISIONED_BASE=ghcr.io/hazer-bjtu/simplex-cpp/build-base@sha256:<verified-digest>`
to reuse an existing dependency layer with BuildKit. That image must already
contain the pinned GCC, Boost, nlohmann/json and yaml-cpp releases. The final
stage provisions SQLite, checks the compiler aliases, and builds json-schema-validator.
The default
`PROVISIONED_BASE=toolchain` builds all dependency stages from the pinned GCC
image. Validate the resulting image before publishing and updating CI digests.

```bash
echo <PAT> | docker login ghcr.io -u Hazer-BJTU --password-stdin   # PAT: write:packages
docker build -f docker/Dockerfile.build-base \
    -t ghcr.io/hazer-bjtu/simplex-cpp/build-base:boost1.91-gcc14 \
    -t ghcr.io/hazer-bjtu/simplex-cpp/build-base:latest .
docker push ghcr.io/hazer-bjtu/simplex-cpp/build-base:boost1.91-gcc14
docker push ghcr.io/hazer-bjtu/simplex-cpp/build-base:latest
```

Once pushed, `Dockerfile.build-context` builds as-is (its `BASE_IMAGE`
default) and anyone cloning the tree gets a working same-context build
without provisioning Boost or the vendored headers locally.

### Publishing the portable base to ghcr (manual)

Same flow, one extra step: the CI job that consumes it pins the image by
digest, so the digest has to be read back after the push and pasted into
`.github/workflows/ci.yml` and `.github/workflows/release-worker.yml`.

The portable recipe also provisions SQLite, builds json-schema-validator for
glibc 2.34, and includes both dependencies' notices. Like build-base, the
recipe supports `PROVISIONED_BASE`, but the
input must be a verified **portable** image with Python 3 and the matching
compiler, dependency set and `/opt/simplex-runtime` contents. Never substitute
the Debian development image. The final stage checks GCC 14.3.0 for C/C++ and
glibc 2.34; compiled artifacts still need floor checks and target-system tests.

```bash
# GCC is downloaded from the pinned original image; no source bootstrap.
# JOBS defaults to 1 for Boost and yaml-cpp.
docker build -f docker/Dockerfile.build-portable \
    --build-arg JOBS=1 \
    -t ghcr.io/hazer-bjtu/simplex-cpp/build-portable:glibc2.34-gcc14.3 \
    -t ghcr.io/hazer-bjtu/simplex-cpp/build-portable:latest .

echo <PAT> | docker login ghcr.io -u Hazer-BJTU --password-stdin   # write:packages
docker push ghcr.io/hazer-bjtu/simplex-cpp/build-portable:glibc2.34-gcc14.3
docker push ghcr.io/hazer-bjtu/simplex-cpp/build-portable:latest

# then pin it in the workflow:
docker buildx imagetools inspect \
    ghcr.io/hazer-bjtu/simplex-cpp/build-portable:glibc2.34-gcc14.3
# -> paste the Digest into the portable-release job's `image:` as @sha256:…
```

The tag encodes both halves of what the image promises — the glibc floor and
the compiler — because those are the two things a consumer needs to know and
the two things a rebuild could silently change. `latest` is a convenience
alias; CI continues to use the version tag plus an immutable digest.

The Dockerfile downloads GCC from the original portable image at
`sha256:911758332795a533364858149b8475a4a2a6743de0a11a947e8e89f40d101eb1`.
Keep that GHCR image version available even after updating the tags: it is an
explicit build input. Only GCC executables, headers and runtime libraries are
copied; Boost and yaml-cpp are built afresh. This preserves the validated
GCC 14.3.0/glibc 2.34 toolchain without a source bootstrap on cache misses.

### Updating the musl dependency image

`Dockerfile.build-musl` builds json-schema-validator with the Alpine toolchain
and provisions the verified SQLite 3.54.0 amalgamation. SQLite is compiled from C source with the musl
compiler when the project builds; no glibc library is copied into this image.
The musl project build selects both `-DCMAKE_C_COMPILER=gcc` and
`-DCMAKE_CXX_COMPILER=g++` explicitly.

For an incremental dependency update, `PROVISIONED_BASE` accepts the exact
verified digest of an existing build-musl image. It must retain the musl
compiler, bundled runtime, Python and other pinned dependencies. The default
`PROVISIONED_BASE=toolchain` builds the complete image from the pinned Alpine
base. Dependency compilation defaults to `JOBS=1`.

```bash
docker build -f docker/Dockerfile.build-musl \
    --build-arg JOBS=1 \
    -t ghcr.io/hazer-bjtu/simplex-cpp/build-musl:musl1.2.6-gcc15.2 .
```

After validating and publishing the image, update `BUILD_IMAGE` in
`.github/workflows/musl-portable.yml` to its verified registry digest. The
worker release workflow reuses that workflow, so it consumes the same image.

### Behind a proxy

Two separate channels, neither requiring persistent config changes:

- **Registry pulls** go through the docker *daemon* — configure its proxy
  once (`docker info` shows it), or pre-`docker pull` the base layers.
- **`RUN` steps inside the build** (apt, wget, Boost/yaml-cpp sources) take
  BuildKit's predefined proxy build args, which vanish with the command:

```bash
docker build -f docker/Dockerfile.build-base \
    --build-arg HTTP_PROXY=http://<proxy>:<port> \
    --build-arg HTTPS_PROXY=http://<proxy>:<port> \
    --build-arg NO_PROXY=localhost,127.0.0.1 \
    -t simplex-build-base:local .
```

## The same-context contract

- One image ⇒ one toolchain identity (`GNU-14.3.0` here). Host and every
  plugin built in a single configure+build inside the image are
  self-consistent — that is the whole point.
- **One toolchain, literally.** The gcc image ships its GCC as
  `/usr/local/bin/g++` (14.3.0) while the Debian base *also* carries a
  distro `/usr/bin/g++-14` (14.2.0 here). The tree pins the compiler by
  the **name** `g++-14`, which PATH would resolve to the distro one —
  splitting the context into project@14.2.0 + Boost@14.3.0, a split the
  admission fingerprint cannot see (it hashes only the project-side
  compiler). The base image therefore aliases
  `/usr/local/bin/g++-14 → g++` and `/usr/local/bin/gcc-14 → gcc`, keeping
  both C++ project code and the C SQLite amalgamation on the same compiler
  release that built Boost. Verified by the generated
  `version.hpp` inside a built image: `GNU-14.3.0`.
- Artifacts from the image will **not** load against hosts built in any
  other context (e.g. the local WSL g++-14.2.0): the admission gate in
  `extensions/plugin_magic.hpp` rejects exactly that mixing, by
  design. Same context, not portable.
- Project context Dockerfiles use `-j4`; build-base dependency provisioning
  defaults to `JOBS=1`. Containers share the host's CPUs, so choose resource
  limits and parallelism that leave the WSL services responsive.
