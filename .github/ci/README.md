# Ordinary CI job selection

The PR/main workflow stays unconditional. `changes` computes one category from a
complete local Git diff and derives all native producer/consumer decisions.
`hub-test` and `hub-panel` always run their full existing suites.

| Category | `build-test` Debug/Release | `portable-release` | `staged-runtime` Ubuntu/AlmaLinux | `hub-e2e` |
| --- | --- | --- | --- | --- |
| Native/runtime or unknown | Run | Run | Run | Run |
| Hub integration | Skip | Run | Skip | Run |
| Independent docs/panel/PTC | Skip | Skip | Skip | Skip |
| Content-verified version-only | Skip | Skip | Skip | Skip |

## Manual Windows x64 baseline

In **Actions → Windows x64 baseline → Run workflow**, select the branch and
start the run. GitHub displays the dispatch button once the workflow file is on
the default branch. This standalone workflow has one trigger, `workflow_dispatch`.
Ordinary PR/main CI and release workflows run independently of it.

One Windows Server 2025 x64 runner builds the default CMake target
set with tests enabled and runs the registered Windows tests in both Debug and
Release. The `use_cache` input defaults to true and caches compiled vcpkg
packages for the runner image and dependency recipes. Clear it to exercise a
cold build. Each configuration builds its test hosts and plugins together.
The suites cover dependencies, file I/O, cross-process locking, DLL admission,
all bundled model providers, and tool and hook lifetimes. A loopback model
exchange exercises shared Asio across a DLL boundary. A PE inspection checks
factory exports and shared runtime imports. Relocated hosts exercise Unicode
installation and schema paths. A separate host loads a module with its own
vcpkg DLL dependency. Process tests drive native child launch, separate
byte streams, timeouts, descendant-held output, and confirmed PowerShell
commands through the intrinsic process tool. The ConPTY suite
exercises console I/O, host resize, descendant output, shutdown and handle
cleanup. A tool-level session checks input admission and merged output. The
native CLI suite installs the complete worker, manager and bundled plugins,
moves the installation to a Unicode path, and starts the real worker from a
different working directory. It checks the compiled protocol and console
shutdown. `windows_managed_worker_lifecycle` drives a real worker through
`simplex run` using a managed allocation, SQLite and a loopback model. It
checks inspection and mutation while the worker holds its lease, verifies the
previous pipe tool result in the first model request after restart, and repeats
removal after shutdown. A SQLite store test checks the main database DACL after creation
and reopening. See the
[local Windows commands](../../docs/building/local.md#windows-x64-dependency-build).

The manual baseline also runs
`python -X utf8 cmake/windows/test/check_powershell.py build-windows-msvc-release --hub-worker <staged-worker>`.
It repeats the Release process tests with Windows PowerShell 5.1 and portable
x64 PowerShell 7.3.0, 7.6.11 and 7.7.1. It verifies the official ZIPs against pinned
SHA-256 digests and extracts them to temporary directories. Use
`--archive-dir <directory>` with all three original ZIPs for an offline run.
The Hub test runs while the 7.3.0 directory still exists. It verifies that
a supervised worker accepts the ZIP with its bundled `AppxManifest.xml`,
keeps executing 7.3.0 after a configuration edit, and selects 5.1 on restart.
It also checks native arguments and the actual tool error sent to the model.
Omit `--hub-worker` for the native matrix alone.

The same manual job stages Release in a path containing spaces, installs the
locked Hub dependencies on Node 24, typechecks and builds the panel, then runs
the local launcher and supervisor suites. The computer use tests run real
helper processes with simulated displays and input. They check that Windows
DPI awareness applies to the helper without changing the Hub environment.
The required offline Hub/worker
tests create a managed session through the API, approve a real process tool,
and verify its SQLite snapshot, restored model conversation and removal. They
also exercise startup failure, oversized management requests, retrying removal,
and job termination after an intermediary exits. The recovery suite runs the
staged npm CLI across crashes, including interruption before publishing a new
PID and recovery with old or mixed lifecycle metadata. Its SQLite and JSON
workers reconnect with the original PID, creation time and worker ID and
complete a model request. A root that exits first retains its job across
Hub restart until natural or forced descendant exit permits start and deletion.
Real SQLite clean-forks exercise parent force kill through nested headless
Windows jobs. A pending tool confirmation is cancelled through the panel
protocol, then the suite reads the denied result from SQLite and sends the
same worker another input. The recovery test replays a previous process snapshot
and a pending allocation journal without a PID binding. It verifies that force kill
clears a child's job while the original parent remains connected. To start
the family with an older build locally, set `SIMPLEX_E2E_PREVIOUS_HUB_CLI` to
its built CLI entry point. The manual job also installs Playwright's pinned
Chromium headless shell. Two pages open the same cleanup confirmation. After another client starts
a replacement, the old prompt closes and a delayed HTTP request receives 409.
For that test locally, set `SIMPLEX_WINDOWS_BROWSER=chrome` for an installed
Google Chrome or `chromium` for the Playwright browser.
Missing worker binaries, plugins or schemas fail the job.

The `windows-x64-worker` Actions artifact contains a Release `.tar.gz` and
`SHA256SUMS`. Its `BUILD-INFO.json` identifies the tested source and build
environment. To repeat the packaging check after a Release run of `prepare.ps1`,
use Python 3.12 or later from the project root:

```powershell
python -X utf8 cmake/windows/package_worker.py build-windows-msvc-release worker-release
$archive = Get-ChildItem -LiteralPath worker-release -Filter '*.tar.gz'
python -X utf8 cmake/windows/test/check_worker_package.py $archive.FullName
```

The packager locks its output directory and recovers interrupted publications
before validating the next build. Publishing `SHA256SUMS` commits the archive
and checksum together. A cleanup warning identifies retained files that the
next run will retry. The default example output and the packager's sibling
workspace are Git-ignored.

The check extracts the archive under a Unicode path and exercises the packaged
executables and plugin DLLs from another directory. A loopback model calls
the packaged `noop_probe` tool through a real worker with SQLite persistence.

The final job consumes that archive and the tested Hub npm tarball on a
separate runner. It builds a temporary Windows Server Core 2025 container
with the x64 VC++ runtime, a Node runtime and an offline npm cache. The
unprivileged container account installs the Hub and drives its real
`install-worker` CLI. A test transport serves the two worker assets and
release metadata for their expected GitHub URLs. No release tag is required.
The job checks the user PATH and serves a loopback HTTPS model trusted through
Windows ROOT. The installed worker loads the dynamic tool and hook, runs a
pipe child, exchanges input and merged output over ConPTY, and resumes its
SQLite conversation. The `windows-installed-runtime-evidence` artifact
contains the worker digest, runtime versions and session results.

Leave `runtime_from` empty for a full baseline. To recheck the exact same
worker and npm packages after changing the clean-host test, enter the earlier
baseline run ID. Its package-producing job must have succeeded on the same
branch. The verifier checks the producer revision and accepts changes limited
to the runtime test or its CI configuration. Both paths of a rename must qualify.
It compares both revisions' parsed
workflow settings and producer jobs, including the CMake, worker archive and
npm packing steps. Changes to these definitions require a full run. The evidence records the producer
run, both package digests and the verifier revision.
Changes to the shared Windows action definitions also require fresh packages.

To rehearse the installed workflow on a development machine, pass
`-WorkerArchive`, `-HubTarball`, and `-Local` to
`cmake/windows/test/check_clean_runtime.ps1`. Local mode uses a process-scoped
CA file and `--no-update-path`. The clean job performs its ROOT and user PATH
checks inside the disposable image.

## Windows in a tagged release

PRs and pushes to `main` run ordinary CI. Use the manual baseline above for
Windows development checks. A version tag on a commit reachable from `main`
starts `release-worker.yml`. Its `windows-worker` job uses the same build
and packaging action with the Release configuration. It runs all registered
CTest cases and checks the relocated archive. The worker and its native
plugins are built together. The archive records the toolchain in `BUILD-INFO.json`.

The `windows-installed-runtime` release job downloads the Windows worker and
the npm tarball from the tag workflow's Linux `build-hub` job. It installs
these exact files on clean Server Core and records their SHA-256 digests.
Asset assembly waits for this check and the Linux and PTC tests. The shared
`SHA256SUMS` lists the glibc worker, musl worker, Windows worker and PTC source.
Draft preparation verifies both Windows acceptance digests. The npm publish
job checks its tarball against the accepted digest before contacting the registry.

To finish an interrupted publication, the owner can dispatch **Release worker**
with `release_tag` and the original tag workflow's `source_run_id`. Recovery
checks the tag commit and passing producer, Windows acceptance and assembly
jobs, downloads the original artifacts and report, and verifies their bytes
before resuming the draft and npm publication. For tags predating the Windows
package, select the original tag as the workflow ref to use its release asset
format.

## Separate manual musl validation

`musl-portable.yml` is dispatched manually and is not a dependency of ordinary
CI. Tag releases reuse it and require its success before assembling release
assets. It builds Release, tests the portable archive
on Ubuntu/AlmaLinux and runs offline Hub E2E. See
[the musl guide](../../docker/MUSL_EXPERIMENT.md#manual-ci-validation).
Changes confined to this workflow use the same exact-path exception as other
out-of-scope workflows; unknown automation paths and Docker packaging changes
still conservatively select native validation.

## Verified version-only bypass

`version-only.mjs` checks content before applying the ordinary path rules. The
bypass applies only when the complete PR/main comparison changes **exactly**
`VERSION`, `hub/package.json`, and `hub/package-lock.json`. All three must be
existing regular files modified in place with unchanged modes. Additions,
deletions, copies, renames, symlinks and mode/type changes cannot qualify.

Both revisions must contain synchronized, valid `MAJOR.MINOR.PATCH` versions
(no leading zeros), and the old and new versions must differ. As in the repository
version checker, surrounding whitespace in `VERSION` is ignored. Only these JSON
values may change:

- `hub/package.json.version`
- `hub/package-lock.json.version`
- `hub/package-lock.json.packages[""].version`

Every other JSON value must be unchanged, including scripts, engines, dependency
versions, lockfile format, integrity and resolution data. JSON whitespace and
object key order are ignored; strings compare by decoded value, while array order
and value types are preserved. Number tokens must keep the same spelling: for
example, `1` to `1.0` conservatively rejects the bypass. This also prevents
JavaScript integer rounding from concealing changes to large numeric values.
Duplicate decoded keys at any depth, malformed JSON, invalid UTF-8 and a JSON BOM
are rejected. The verifier reads Git blobs without executing their contents;
metadata reads are bounded to 16 MiB and JSON nesting to 128 levels.

False eligibility uses the existing path rules, which still classify `VERSION`
as native and Hub manifests as integration. Unreadable or ambiguous metadata
selects the full-validation fallback. Extra paths, including documentation, make
the bypass ineligible. A final version bump cannot hide earlier implementation
changes in the same event range. `versioning/**` and CI automation remain native.

For eligible changes, all four worker-dependent job groups are skipped together;
no consumer downloads a missing artifact or substitutes an older worker. The
unconditional `changes` job still runs classifier/gate/workflow regression tests
and `node versioning/sync_version.mjs --check`. Full Hub and panel suites still
run. The summary states **content-verified version-only bypass** and the version
transition. `version_from` and `version_to` outputs are mandatory for this category;
the gate rejects missing/invalid transitions, inconsistent decisions and failed
or cancelled retained jobs.

This exemption applies only to ordinary pull requests and pushes to `main`.
Tag-triggered release verification, LTO builds, packaging, npm publishing,
recovery and documentation workflows are unchanged. A release tag still validates
the actual tagged version through the complete release workflow.

## Rules and range handling

`selection.mjs` is the single rule source. All files under the native package
trees, `third_party/`, `cmake/`, and `docker/` trigger full native validation,
including README files, schemas, skills, prompts, config templates and scripts.
Root `CMakeLists.txt`, `VERSION`, `ci.yml`, and everything in `.github/ci/` do too.
No per-package target selection or extension-based exclusions are used.

`hub/web/**` and `hub/test/browser/**` are panel-only. Other `hub/**` paths select
Hub integration, including shared protocols, launch config, test helpers,
fixtures, package locks and build/test configuration. The broad boundary is
intentional; it can be refined after observing actual runs.

Root `docs/**`, `assets/**`, `README.md`, `CONTRIBUTING.md`, `SECURITY.md`,
`LICENSE`, `.gitignore`, `.github/ISSUE_TEMPLATE/**`,
`.github/PULL_REQUEST_TEMPLATE.md`, and the dedicated `docs.yml`,
`release-worker.yml` and manual `panel-performance.yml` workflows do
not select native work. These community-file exceptions do not exclude other
`.github/**` files; unknown workflows and automation still select full validation.
Docs and release workflow behavior is unchanged.

`changes.mjs` separates range resolution from NUL-delimited name-status parsing.
PRs compare the target merge base to the checked-out PR revision, including all
PR commits. Main pushes compare event `before` to `after`, including squash,
rebase and multi-commit merges/pushes. Both rename paths and deleted inputs are
classified. Checkout uses full history. Missing/zero/unavailable SHAs, unsupported
events, malformed diff data or checkout mismatches fall back to full validation.
Invalid job-output combinations fail instead of being silently accepted.

Every run prints changed paths (JSON-escaped) and writes a selection summary.
Consumers only download current-run artifacts after a successful selected
`portable-release`. There is no cross-run worker reuse.

## E2E boundary

`hub-e2e` runs `npm run test:e2e`: Hub and real worker integration with the offline
provider. It has no browser dependency. `hub-panel` runs browser tests against the
stub Hub; `npm run check:panel` remains a manual real-browser acceptance check.

`SIMPLEX_E2E_REQUIRED=1` makes the ordinary E2E helper reject a missing or
non-executable worker, missing default/compact prompt, missing mock-provider or
process declarations, and a worker that cannot start because its shared runtime
cannot load. Selected CI fails rather than passing a skipped suite. Local tests
retain convenient skipping when the worker/default prompt is unavailable.

`test/e2e/docker-worker.test.js` remains independently opt-in with
`SIMPLEX_DOCKER_WORKER_TEST=1`; it requires an already-running container that
provides this revision's `simplex` installation and a non-root host Hub. The
test header lists `SIMPLEX_DOCKER_MANAGED_CONTAINER` and its optional variables.
It is not made mandatory by the ordinary CI strict flag.

## Stable required check

The final **CI gate** runs with `if: always()` and checks classifier output plus
all actual job results. Selected jobs (including the always-selected Node jobs)
must succeed. Unselected jobs must be skipped. Failure, cancellation, invalid
outputs, unexpected success/skip, or a missing result fails the gate.

The active **Protect main** ruleset (ID `22719751`), verified on 2026-10-11,
requires only **CI gate** from the GitHub Actions integration. Conditionally
scheduled individual jobs are not separate required checks; the gate checks
their selected/skipped outcomes and both always-selected Node job groups.
This is the observed repository setting, not a workflow that changes settings.
A wholly cancelled workflow cannot report a successful gate and cannot satisfy
this requirement.

## Validation and measurement

All workflows use `actions/checkout@v4` and `actions/setup-node@v4`, matching the
existing native CI and release baseline. A future upgrade should update every
workflow together after validating the runner and container requirements.
`workflows.test.mjs` checks that each action uses the same reference throughout
the workflow directory; it runs in the `changes` job before classification.

The Hub's `test/configurations.test.js` checks exact equality between the
canonical `load/schemas/config.example.yaml` and bundled `hub/schemas/worker.yaml`.
The always-selected `hub-test` job runs this check on both supported Node versions.
Update both files together when changing the worker configuration template.

Run CI selection, range, gate and workflow consistency checks without any package
dependencies:

```sh
node --test .github/ci/*.test.mjs
```

Run worker admission regression tests after installing Hub dependencies:

```sh
node --test hub/test/worker-preconditions.test.js
```

For real rollout verification, compare docs-only, panel-only, Hub-integration,
native, verified version-only and mixed PR/main changes. Use the selection summary
and the Actions job list to confirm the table, intentional consumer skips and
retained full native matrices. Record total runner minutes and wall time separately; local classifier
tests demonstrate scheduling decisions, not measured production cost savings.

## Independent PTC interpreter

`ptc/**` and `.github/workflows/ptc.yml` select no jobs in the ordinary native
validation chain; the focused worker integration workflow below is separate. `ptc.yml` separately tests the self-contained uv package only
on PR/main changes to those two path patterns. Its tests do not use the worker,
Hub, or release artifacts. Unrelated changes do not run interpreter CI. Mixed
changes retain the union of each component's checks; shared classifier changes
still select full native validation. Do not require the path-filtered PTC check
unconditionally in branch rules, since an unrelated PR has no such check.

## PTC worker integration

`ptc.yml` retains isolated Python unit tests. `ptc-worker.yml` independently
builds only the PTC adapter and Application/configuration/manager test targets against
the pinned build-base toolchain, installs the locked Python interpreter, and
runs real CLI/daemon plus offline worker tests. Its PR/main path filter covers
PTC, worker/runtime dependencies and CMake configuration. PTC-only changes do
not select the ordinary full native/portable/cross-platform chain. This targeted
job builds its own dependency closure; it does not depend on a portable producer
that is intentionally skipped for Python-only changes.
