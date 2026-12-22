# simplex hub

A Node.js server that runs `simplex_worker` sessions and gives them a browser
panel.

The hub launches workers, collects their events, displays tool confirmations,
and retains process output. The old one-to-one terminal server `simplex_shell`
is deprecated source only and is no longer built or installed.

The hub implements the server side of
[`docs/core/worker-protocol.md`](https://github.com/Hazer-BJTU/simplex-cpp/blob/main/docs/core/worker-protocol.md). The worker and
hub share the direct session-root persistence layout described below.

## UI contract SDK

Release builds also expose the ESM subpath `@hazer-bjtu/simplex-hub/ui` for
independent TUI and Web clients:

```ts
import { PANEL_PROTOCOL } from '@hazer-bjtu/simplex-hub/ui';
import type { PanelMessage, HubMessage } from '@hazer-bjtu/simplex-hub/ui';
```

This entry point contains types and static constants only; applications own
transport, validation, state and recovery. It does not start the Hub or require
its runtime dependencies when imported. The combined npm package still installs
those dependencies for the CLI. Only `./ui` is a supported package API; server
internals and the package root are not exported. Availability starts with the
release containing the SDK packaging change; older releases do not include it.
See the [UI SDK guide](https://hazer-bjtu.github.io/simplex-cpp/hub/ui-sdk.html) and
[contract maintenance reference](https://github.com/Hazer-BJTU/simplex-cpp/blob/main/hub/ui/README.md).

## Requirements

- Node.js 22.18 or newer (developed on 24). The floor is a functional
  requirement rather than a conservative one: the hub loads
  [`shared/protocol.ts`](shared/protocol.ts) directly through Node's TypeScript
  type stripping, which became the default in 22.18. Source development uses
  type stripping; the npm release includes emitted JavaScript.
- A worker installation: use `simplex-hub install-worker`, download a binary
  release manually, or build it with the repository's normal CMake flow.
- Runtime dependencies: `ws` for WebSockets, `yaml` for operator configuration,
  `tar` for validated worker archive extraction, and `undici` for installer
  HTTP(S) requests with environment-based proxy routing. Everything else in
  `package.json` is a development dependency.

## Quick start

For a published installation:

```sh
npm install -g @hazer-bjtu/simplex-hub
simplex-hub install-worker --platform linux-amd64-standard --update-path
# Open a new Bash shell or source ~/.bashrc before starting the Hub.
simplex-hub --help
```

The package includes the web panel but not the C++ worker. The standalone
installer fetches the latest stable official GitHub release into
`~/.simplex/worker`, verifies the checksum and complete tree, and checks startup
without Hub configuration or credentials. The Linux `--platform` choices are
`linux-amd64-standard` (host glibc >= 2.34 and OpenSSL 3) or
`linux-amd64-bundled` (bundled musl loader, OpenSSL and runtime dependencies).
Both need Linux x86_64, Bash and util-linux `flock`; standard needs `ldd`, while
bundled needs `dirname` and `readlink`. For a release containing the Windows
archive, choose [Windows x64](#windows-local-development) (`windows-amd64`).
See [Hub npm package](https://github.com/Hazer-BJTU/simplex-cpp/blob/main/docs/hub/npm-release.md) for the
package contents and the public UI SDK.

Use `--directory DIR` and `--version vX.Y.Z` to select the installation and
release; `--source github` is the only supported source. Same-version installs
check required files and skip replacement when the platform matches, unless
`--reinstall` is set. Changing platform replaces the complete installation. Known
downgrades require `--allow-downgrade`; unknown non-empty directories require
`--overwrite`. These flags are independent, and dangerous targets remain
forbidden. Stop workers before replacing their complete installation tree;
custom files inside it are removed. Failed preparation preserves the old tree;
replacement has rollback and recovery on the next installation attempt.
After publication commits, obsolete backup cleanup failures are warnings and
do not block PATH handling or later invocations; each attempt uses independent
staging/backup directories. Genuine rollback failures retain recovery files and
remain errors.

The downloader automatically honors `HTTP_PROXY`, `HTTPS_PROXY` and `NO_PROXY`
(including lowercase forms, which take precedence) for metadata, checksums,
archives and redirects. Use HTTP(S) proxy URLs; no Node-specific flag is needed.
Without proxy settings it connects directly; proxy failures do not fall back
to a direct connection.

On Linux, `--update-path` replaces the marked PATH block in `~/.bashrc`.
`--no-update-path` skips it; unspecified behavior prompts only in a terminal.
Non-interactive use prints a manual command. Malformed markers and symlinked
`.bashrc` files require manual editing. A failed PATH update leaves the worker
installed and returns a nonzero code. Restart the Hub from an updated shell or
use the absolute installed `bin/simplex` in a saved local launch configuration.
Managed shell blocks use LF, preserving unrelated lines' original endings.
For standard packages, a directory containing `:` can be installed but cannot be added to PATH;
`--update-path` fails without changing `.bashrc`, and the installer provides
absolute command/launcher instructions instead of an invalid export. Bundled
installation directories cannot contain `:` (loader search-path separator).
Downloads install executable code/plugins; release checksums detect corruption,
not independently authenticated publisher identity. See the
[installation guide](https://github.com/Hazer-BJTU/simplex-cpp/blob/main/docs/getting-started/installation.md)
and `simplex-hub install-worker --help` for the full contract.

```sh
cd hub
npm install
npm run build        # bundles the panel into web/dist
npm start
```

Then open <http://127.0.0.1:8800>. In **Configurations**, find the default
worker YAML. Choose **Open** if a host editor is configured, or **Download**
the file, edit it locally and choose **⋯ → Replace from file**. Create a session, select
both saved configurations, and press *Start worker*. The local template uses
`simplex run`; install `simplex` on PATH or edit its executable path.

Configuration files and session data default to `~/.simplex/hub`; use
`--data-dir` to choose another root. See [Configuration UI and lifecycle](https://github.com/Hazer-BJTU/simplex-cpp/blob/main/docs/hub/configurations.md)
for editing, endpoint discovery, Docker launch profiles and snapshot reuse.

The default worker template uses `YOUR_*` placeholders for the provider, plugin,
model and API endpoint. Fill them before starting a worker. Export the key the
template refers to; the worker expands `${MODEL_API_KEY}` at startup:

```sh
export MODEL_API_KEY=your-key
```

### Windows local development

For a release containing the Windows archive, use
`simplex-hub install-worker --platform windows-amd64`. Install the x64
Visual C++ v14 Redistributable specified by the package. Use `--update-path`
to prepend the installed `bin` to your user PATH, then open a new terminal.
`--no-update-path` prints a command for the current PowerShell session.
Choose an installation directory under a parent you control; keep worker
state elsewhere. Stop workers before upgrading. After an interrupted install,
repeat the same command and directory to recover the previous tree. Use
`--reinstall` to replace an incomplete installation.
Windows recovery journals record the target name, its parent directory and the
file IDs of the original and prepared directories. If another installation
occupies the target, recovery reports a conflict and retains the live tree,
backup and journal. New journals use a versioned attempt name. If a downgraded
Hub CLI reports `Invalid installation recovery journal`, keep the backup and
journal in place and retry with the CLI that wrote the journal or a newer one.
Use the current CLI for unversioned journals left by earlier test builds.
When ownership cannot be established, inspect the directory printed in the
error and the live installation before choosing which tree to keep.

Build the x64 worker using the [Windows build instructions](../docs/building/local.md#windows-x64-dependency-build).
Before starting the Hub, provision its data directory with a private,
inheritable ACL. The deployment controls this ACL. Session tokens, configuration
files and startup records inherit access from that directory. The target
manager creates and checks the separate worker allocation's DACL.

Run these commands from the repository root in PowerShell with the Release build:

```powershell
$worker = (Resolve-Path .\build-windows-msvc-release\bin\simplex_worker.exe).Path
$env:Path = (Split-Path $worker) + ';' + $env:Path
npm.cmd --prefix hub ci
npm.cmd --prefix hub run build
node .\hub\bin\simplex-hub.ts --worker-bin $worker --data-dir "$env:LOCALAPPDATA\Simplex\Hub" --mock
```

Use the local launch profile with `simplex.exe` on PATH, or set
`management.executable` to its absolute path. The manager supplies the worker
configuration path. An offline session can use the `mock` provider and
`mock-auto` model. Approve its proposed command, stop the session and start it
again to continue its saved history. For a remote worker, choose a
`mock.toolCommand` appropriate to the target shell.

### In a disposable container

This is the way to drive the hub by hand. A session can propose arbitrary
commands through the process tools and, once confirmed, they run wherever the
worker runs. The container limits access to host files unless volumes are
mounted:

```sh
docker build -f docker/Dockerfile.hub-test -t simplex-hub-test .
docker run --rm --init -p 127.0.0.1:8800:8800 simplex-hub-test
# → http://127.0.0.1:8800/?token=simplex-hub-dev
```

It carries the worker (Debug, built in the image), the hub, its dependencies,
and the offline mock provider. In **Configurations**, create a launch file and
a worker file from the default templates. Set `management.executable` to
`/src/build/bin/simplex` in the local launch file and configure the worker provider
explicitly. Save both and select them for your session. Add
`-e MODEL_API_KEY=sk-...` to use a real provider as well — a session chooses
its profile either way — and `-v simplex-hub-data:/data` to keep sessions after
the container is gone. `docker run -it --rm simplex-hub-test bash` gives a shell
in the same tree. Volumes and bind mounts retain worker-written state on the
host after the container exits. Treat mounted workspaces and session data as
persistent, writable data; keep unrelated host files outside those mounts.

The image mounts nothing from the host, runs unprivileged, and publishes the port
to loopback only. See
[docker/README.md](../docker/README.md#the-hub-test-image) for what that does and
does not protect against.

### Try it without credentials


The hub can serve its own scripted model, which makes the whole chain —
including tool calls, confirmations, and persistence — clickable offline:

```sh
npm start -- --mock
```

Create launch and worker configurations from the default templates. Configure
the worker YAML explicitly with `driver_model: mock`, a `providers.mock` entry
using `plugin: deepseek`, and a mock model such as `mock-auto`. The Hub
refreshes the mock endpoint at launch when mock mode is enabled. Select those files for a session, start it,
send any message, and approve the `run_command` confirmation the mock proposes.
The mock scenarios are selected by model name:

| Model | Behaviour |
| --- | --- |
| `mock-flash`, `mock-auto`, `mock-tool` | propose a `run_command`, then finish once results arrive |
| `mock-text` | reply with text |
| `mock-echo` | echo the last user message |
| `mock-slow` | wait before replying, for cancellation testing |
| `mock-error` | fail the request |

## Workers in a container

The hub can run on the host and put every worker inside a container you already
manage. The hub never builds an image or creates, starts, stops and removes a
container: it only runs the installed `simplex` command there with `docker exec`.
Nothing about the protocol changes. The worker dials the hub, so the only thing
that has to be right is *which address it is told to dial* — and whether the
container can reach it.

Prepare a container with this revision's `simplex` installed and keep it
running, then create a **Docker (running container)** launch configuration in the
editor. Set `management.target.container`, the container path of
`management.executable`, and a container-local `management.root`. The complete
walkthrough — image, retention, network and allocation root — is in
[Docker worker deployment](https://github.com/Hazer-BJTU/simplex-cpp/blob/main/docs/deployment/hub.md#run-a-docker-worker).

```jsonc
{
  "management": {
    "target": { "kind": "docker", "command": "docker", "args": [], "container": "simplex-worker" },
    "executable": "/opt/simplex/bin/simplex",
    "cwd": "/home/operator",
    "env": {},
    "root": "/var/lib/simplex/allocations"
  },
  "worker": { "threads": 1, "connectHost": "172.17.0.1" }
}
```

Before the first target mutation the hub checks, in order, that the container is
running, that `simplex --version` works inside it, and that the advertised event
endpoint is not an address the container cannot use. A failed check refuses the
start; a new session stays unbound, so its configuration can still be edited.
`management.target.preflight` adjusts the checks, their deadline and the
inspected channels.

`worker.connectHost` (or per-channel `endpoints`) must name an address reachable
from the container: the Docker bridge gateway (`172.17.0.1` on the default
bridge) or `host.docker.internal` when the container was started with
`--add-host=host.docker.internal:host-gateway`. Loopback inside the container is
the container itself. The hub must listen on an address that is reachable from
the container's network.

The allocation (`management.root/<id>`) lives inside the container. State and
memory therefore survive worker stop and start but not container replacement;
mount that root when the container may be recreated. The hub-owned session
directory holds its bookkeeping, logs and launch snapshot only.

Stopping a session sends the worker's shutdown signal and waits for the
foreground `docker exec` to end; the container keeps running. Deleting a session
retires its allocation. Keep the container until every session that targets it is
deleted.

### With a real model instead of the mock

The same launch configuration, without `--mock`, talks to `api.deepseek.com`.
Start the hub normally and create the Docker launch profile plus a worker
configuration that selects a real provider:

```sh
node bin/simplex-hub.ts --no-mock --listen 0.0.0.0:8800 --panel-token dev \
    --data-dir /tmp/docker-hub
```

Provide the model credential to the **container's** environment, for example
when creating it:

```sh
export MODEL_API_KEY='your-api-key'
docker run -d --name simplex-worker --network host -e MODEL_API_KEY \
    simplex-worker:latest
```

The worker expands `${MODEL_API_KEY}` from its own environment, which is the
container's; `docker exec` does not forward the hub's environment. Export it
before creating the container; later host exports do not update a retained
container. The bundled YAML uses `api_key: ${MODEL_API_KEY}`. When the key
is missing, the worker reports:

```
Worker: required credential variable is unset or empty
```

To check the forwarding on its own, before blaming the API:

```sh
docker exec simplex-worker sh -c 'test -n "$MODEL_API_KEY" && echo "the container can see the key"'
```

Two things to know before reading the result:

- **The model name is this project's alias, not the public one.** The plugin
  advertises `deepseek-flash` and `deepseek-v4-pro` and enables thinking mode
  (`llm/README.md`), which is not the `deepseek-chat` the public API reference
  lists. It is rendered straight into the worker's configuration, so if the
  endpoint rejects it, change it in the session's spec rather than in code.
- **A real model is slower in a way the panel is honest about.** There is no
  token streaming anywhere in this path — the worker carries whole messages — so
  the reply appears when it is finished. The activity cue shows that the run is
  waiting and explains that the reply appears when complete.

## Configuration

Copy [`hub.config.example.jsonc`](hub.config.example.jsonc) to
`~/.simplex/hub/hub.config.jsonc` (or `<dataDir>/hub.config.jsonc`), or pass
any file with `--config`. Comments are allowed:
the reader strips `//` and `/* */` before parsing, and the file stays valid JSON
without them. Relative paths resolve against the configuration file's
directory; command-line paths resolve against the working directory.

The first-run file contains listener/authentication settings and nondefault
startup overrides. Worker/provider defaults, legacy launcher settings and mock
settings are omitted unless explicitly changed. Existing user files are not
rewritten. Configure panel sessions through their launch and worker files.

The table below remains the full runtime reference, including the compatibility
API-launch path. A separate [legacy/test example](hub.config.legacy.example.jsonc)
shows those settings; the [normal example](hub.config.example.jsonc) is minimal.
`worker.persistence.readable` and `launcher.dockerManagementEnv` are accepted
from old files but ignored and omitted from newly generated state/configuration.

For existing direct-binary sessions, startup removes a saved selection of
`prompts/coding_agent.yaml` or `prompts/general_agent.yaml` only when the old file
is missing and the same local installation contains `prompts/default.yaml`.
The omission is saved atomically and logged once; retained old files and custom
paths stay unchanged. A missing custom file produces a start error with the
selected path and remedies. Manager-owned immutable configurations, remote and
command launchers, and executables resolved only through `PATH` are outside this
migration. For editable worker configurations, remove `worker.system_prompt_file`
to inherit the deployed default on upgrade or rollback; also remove any obsolete
Hub-level `worker.systemPromptFile` override. To retain an old prompt explicitly,
install the file and restore its selection. Saved conversation snapshots keep
their base prompts.

| Key | Default | Meaning |
| --- | --- | --- |
| `toolRequests.host`, `toolRequests.port` | inherits `listen.host`, `8801` | independent worker tool-request listener |
| `toolRequests.timeoutMs`, `toolRequests.maxConnections` | `120000`, `128` | hard per-connection deadline and global upgraded-connection limit |
| `toolRequests.questionTimeoutMs` | `1800000` | ceiling for an `ask_user` wait (at least `1000`); the route uses the worker's declared budget, clamped to this value, instead of `timeoutMs` |
| `listen.host`, `listen.port` | `127.0.0.1`, `8800` | panel and API listener |
| `dataDir` | `~/.simplex/hub` | Hub records, config sources, logs and event history; managed worker allocations are separate |
| `computerUse.enabled`, `computerUse.authorization` | `false`, `"allowlist"` | Enable [desktop access](#desktop-access) and choose static IDs or per-session panel grants (`"session"`). |
| `computerUse.allowedSessions` | `[]` | Ordinary session IDs in allowlist mode. Leave empty in session mode. |
| `computerUse.permissions.mouse`, `computerUse.permissions.keyboard` | `false`, `false` | Host limits for each input device. Session mode also requires an individual grant. |
| `computerUse.frameTtlSeconds` | `60` | maximum age of the latest frame for input or cropping |
| `computerUse.screenshots.directory` | `""` | dedicated Hub directory, empty selects `<dataDir>/cache/screenshots` |
| `computerUse.screenshots.maxEdge` | `1280` | Maximum length of the longer PNG edge in pixels. Smaller captures keep their size. |
| `computerUse.screenshots.maxFrames`, `computerUse.screenshots.maxBytes`, `computerUse.screenshots.ttlSeconds` | `20`, `134217728`, `600` | retained PNG count, total byte limit and lifetime in seconds |
| `panel.token` | `""` | shared panel token; required for a non-loopback listener |
| `worker.bin` | `../build/bin/simplex_worker` on POSIX, `../build-windows-msvc/bin/simplex_worker.exe` on Windows | worker executable |
| `worker.args`, `worker.connectHost` | `[]`, `""` | direct-binary flags and a host reachable from workers; empty host derives from the listener |
| `worker.systemPromptFile` | omitted | inherit the deployed worker's default; explicit paths are relative to its installation directory |
| `worker.threads`, `worker.maxExchanges`, `worker.eventCapacity` | `1`, `512`, `1024` | defaults copied into generated worker configurations |
| `worker.autoCompactThreshold` | `0` | last-exchange total-token threshold; zero disables automatic compact; when enabled, exchange-limit exhaustion also triggers it |
| `worker.maxAutoCompactions` | `5` | maximum successful automatic compactions per user request; positive integer |
| `worker.hubRemoteCall` | `true` | include the optional remote-call toolset config for new sessions |
| `worker.confirmationTimeoutMs` | `120000` | confirmation deadline written into the worker configuration |
| `worker.payloadCapacity`, `worker.signalCapacity`, `worker.writeCapacity` | `256` each | independent request, signal and outbound queue capacities |
| `worker.initialBackoffMs`, `worker.maxBackoffMs`, `worker.idleTimeoutSeconds` | `250`, `10000`, `0` | reconnect backoff and optional idle timeout; zero disables idle expiry |
| `worker.stopTimeoutMs`, `worker.sigtermGraceMs`, `worker.sigkillGraceMs` | `15000`, `5000`, `2000` | the stop escalation ladder |
| `worker.persistence.enabled`, `worker.persistence.backend` | `true`, `"sqlite"` | initial worker snapshot policy for API launches without library selectors |
| `worker.memoryRetention.maxArchives` | `5` | compact archive cleanup defaults for new worker configs; zero disables cleanup |
| `worker.environment.workspace`, `worker.environment.platform`, `worker.environment.software` | `""`, `""`, `[]` | descriptive environment context injected into new worker state |
| `providerProfiles` | `deepseek`, `mock` | copied into the generated worker configuration; a session picks one by name |
| `launcher.kind` | `simplex-worker` | `simplex-worker` or `command` |
| `launcher.command`, `launcher.args` | `[]` | template and extra arguments for the `command` launcher |
| `launcher.cwd`, `launcher.pidFile` | `""` | working directory, and the pid file for a launcher that daemonizes |
| `mock.enabled`, `mock.listen`, `mock.profile`, `mock.scenario` | `false`, `127.0.0.1:0`, `mock`, `auto` | offline provider |
| `mock.slowMs`, `mock.toolCommand` | `1500`, `""` | slow-scenario delay and optional proposed command override |
| `subagents` | `maxLive: 16`, `maxChildren: 4`, `maxDepth: 3`, `startupTimeoutMs: 30000`, `maxReceipts: 200`, `receiptTtlMs: 3600000`, `conversationBytes: 1 MiB` | family quotas, startup deadline and operation/conversation retention bounds |
| `limits.transcriptEvents` | `5000` | envelopes retained per session for panel replay |
| `limits.transcriptBytes`, `limits.logRingBytes` | `32 MiB`, `256 KiB` | replay/log memory ceilings; the log ring minimum is 64 bytes |
| `limits.logLines`, `limits.logBytes`, `limits.logFiles` | `500`, `8 MiB`, `2` | captured worker output |
| `limits.maxMessageBytes` | `32 MiB` | largest accepted WebSocket message |
| `limits.pingIntervalMs` | `30000` | worker connection ping interval; `0` disables |
| `limits.confirmIdentityHoldMs` | `15000` | how long a confirmation with an unverified worker identity is held before denial |
| `forceKillProcessGroup` | `false` | whether `SIGKILL` targets the worker's process group |

`npm start -- --help` lists the command-line overrides (`--listen`,
`--data-dir`, `--worker-bin`, `--panel-token`, `--mock`,
`--force-kill-process-group`, `--log-level`).

## Managing workers

Library-selected sessions retain source copies below
`<dataDir>/sessions/<session>/config/`. Managed launches bind an immutable
allocation and publish the effective configuration through `simplex manage` on
the target. Create a new session to change a bound allocation's source or target;
editing the reusable library does not change existing allocations. Legacy command
launches reuse their Hub-local `config/config.yaml`, including operator comments.

The following defaults apply to API launches without library selectors; panel
sessions take model roles from their selected worker YAML.
New DeepSeek sessions default to a separate `providers.modality_assist` entry,
copied from `providerProfiles.deepseek`, and set
`modality_assist_model: modality_assist`. A session-level `model` override
changes only the driver; the assistant keeps the model in the original profile.
Other provider sessions and mock sessions do not acquire a DeepSeek dependency.
For a new session using another provider, set `modalityAssistProvider` in the
session spec to a configured, non-mock profile name to opt in. Set it to `null`
to disable the DeepSeek default for a new DeepSeek session. The assistant always
gets a separate provider entry, and its credentials must be available to the
worker at startup. Existing session files are not backfilled; edit their
top-level `providers` and `modality_assist_model` fields while the worker is
stopped to enable, change or remove the assistant.
After a restart, the session spec reports the saved worker configuration's
`modality_assist_model` provider key (or `null` when absent), even if Hub defaults
or the original session spec have since changed.

Before each launch the hub refreshes only `persistence.directory` (the direct
session root), `client.endpoint`, `security.confirmation.endpoint`, and
`hub_remote_call.endpoint` when configured (including session authentication
tokens), and the active mock provider's dynamic
`endpoint.base_url`. Provider credentials and other operator fields remain intact.
Malformed saved YAML or invalid persistence child paths fail startup without
replacing the file. Updates are published with an atomic rename.
The hub owns this configuration for every launcher. A custom launcher must use
the supplied `{config}` as its authoritative worker configuration. Refreshes
preserve an existing file's owner, group and permission bits; if the worker runs
under another UID, the operator must grant it read access. Native workers and
their tools run with their process's filesystem authority, so a same-UID worker
can edit this saved configuration. Use a separate UID or a read-only mount when
worker-side changes must not become durable operator settings.

The hub then runs the configured launcher. Two kinds ship:

- **`simplex-worker`** — `simplex_worker --config <generated> --session <id>
  --threads N`, which is exactly the command line `core/README.md` documents.
- **`command`** — a template for a wrapper script or a different front end:

  ```jsonc
  "launcher": {
    "kind": "command",
    "command": ["bash", "scripts/simplex-run.sh", "{session}", "--config", "{config}"],
    "args": ["--endpoint", "{endpoint}", "--token", "{token}"]
  }
  ```

  Placeholders are `{session}`, `{config}`, `{data_dir}`, `{session_dir}`,
  `{endpoint}`, `{confirm_endpoint}`, `{tools_endpoint}`, `{token}`, `{threads}`, and
  `{worker_bin}`. An unknown placeholder fails the spawn by name instead of
  being passed through. A launcher that daemonizes must set `launcher.pidFile`,
  because the pid the hub spawned would then name a short-lived wrapper.

Stopping a worker is **protocol first**. The Hub sends the worker's own
`shutdown` signal and waits `worker.stopTimeoutMs`. On POSIX it then uses `SIGTERM` for
`worker.sigtermGraceMs`, then `SIGKILL` for `worker.sigkillGraceMs`. That order
is what makes an orphan controllable — a hub that restarted without its process
table can still stop a worker it can reach over the socket.

*Force kill* in the panel skips straight to the signal and, by default, targets
the whole process group, which also reaches descendants the worker itself does
not promise to terminate. `forceKillProcessGroup` applies the same behaviour to
the automatic escalation; it is off by default. On Windows the foreground
worker starts inside a per-launch Windows Job Object. A detached owner keeps
the job and log pipes alive across a Hub crash. The replacement Hub checks the
worker PID and its creation FILETIME before supervision resumes. A single-process
stop targets that worker. A tree stop checks job membership, terminates the job
and waits for its active process count to reach zero, including descendants
whose parent has exited. The npm package includes the Win32 supervision code
and runs it through system Windows PowerShell. Use a foreground launcher for
verified forced cleanup. Session environment overrides apply at worker creation.
Bare worker commands use the worker's working directory and `PATH`, and relative
Node preloads resolve from that directory. Workers started before job tracking
support individual termination using their recorded creation time.

One local Windows session owns one job at a time. If the root exits while
descendants survive, the panel keeps **Force kill** available across Hub
restarts. Wait for the remaining processes to exit or use **Force kill**.
The Hub checks that the group has drained before admitting a new start or
deleting the session.

New Windows jobs use the global kernel object namespace. A replacement Hub
with access to the job can supervise it from another Windows logon session.
For jobs created by an older Hub, use the original Windows logon session to
clean up surviving descendants. An inaccessible job keeps its cleanup record.

Force-kill confirmation belongs to the displayed launch. If another client
starts a replacement, the panel closes the old confirmation and the Hub
rejects its launch ID. A parent's explicit force kill also drains verified
Windows jobs belonging to its headless children, including nested children.
Use the parent action if its root exited while a child job is still running.
If a worker reconnects after a crash and the Hub cannot verify its process
identity, **Force kill** can still clear its verified child jobs. The response
reports `ok: false` and explains that the parent's termination is unconfirmed.
Its managed dispatch stays pending.

After a Hub restart, sessions, tokens and process records are restored from
`hub.json`. A surviving foreground worker can reconnect at the same address.
The Hub adopts it when its PID and creation stamp still match (Linux `/proc`
start time or Windows creation FILETIME). A managed local launch records its
PID and creation stamp together with the launch ID in the allocation journal.
This binding survives a crash before the Hub saves its session snapshot. Only
evidence from the same launch can settle a pending dispatch. An older journal
without a binding can use a matching tagged process snapshot (the job UUID
also identifies a launch in older Windows snapshots). When upgrading from
v1.3.8 on Linux, the Hub can bind an untagged live worker after verifying its
process start time, command-line session and configuration, and exclusive
allocation lock through `/proc`. For the bundled musl worker, the Hub also
checks the running loader and its package arguments before matching the worker
flags. Missing or conflicting evidence leaves the dispatch pending.

To recover an ambiguous **local Linux** launch while retaining its SQLite
history, stop the Hub and verify that every process from the old launch has
exited and no launcher can still dispatch it. One way to establish this is
to disable automatic Hub and worker startup and reboot the worker host.
With the Hub still offline, back up its `hub.json` and the session's
`sessions/<id>/allocation.json`. Check that the allocation has a local
target, no bound process, and a pending lifecycle matching the session's
`lifecycle_id`. Send a `capture_startup` request through `simplex manage`
with the recorded allocation ID, directory, lifecycle ID and expected
revision to confirm exclusive access. After it succeeds, set only
`lifecycle.dispatch` in the Hub's allocation record to `completed` and set
that session's `process` in `hub.json` to `null`. Restart the Hub and start
the same session. Its allocation and SQLite data stay in place. See the
[management command examples](https://github.com/Hazer-BJTU/simplex-cpp/blob/main/docs/reference/cli.md#manage-worker-storage).

The panel composer always sends messages; it has no command mode or Alt+Enter
switch. During an active run, **Send** becomes **Cancel run** and preserves the
draft. Sending “Continue” as text creates a **new message and turn**. To resume
saved worker state without adding a message, choose **Continue run** in the
Ctrl/Cmd+K palette. This is available for connected idle workers, including
after cancellation, an exchange limit or history restoration; the worker
validates whether its saved state can actually continue. The draft is kept.

The inward-arrow icon beside the token meter is labelled **Compact** on hover.
It archives the conversation and replaces the worker's context with a saved
summary, without submitting or clearing the draft or skill snapshots. It is
enabled when the connected worker and Hub support compaction and no run is
active or awaiting execution admission, even before any token usage is reported.
The worker validates persistence and conversation state. A spinner indicates pending or active compaction; the
conversation displays its result or error. Cancellation uses **Cancel run**.
The action's accessible description includes the reported archive-retention policy.

Message, Continue and Compact all send the current confirmation and model
selections. They share one session-level admission guard: repeated clicks or
another entry point cannot enqueue another execution while acknowledgement is
pending. Rejection or a lost connection releases that guard without automatically
resending the request. After reconnecting, check worker status/history before retrying.

History synchronizes automatically. **Refresh conversation** remains available
in the global Ctrl/Cmd+K palette for manual recovery, including HTTP transcript
recovery when the worker is offline. It does not send a user message.
When a run fails, its transcript shows a visible failure notice with **Error details**
available on demand. A model-request failure suggests **Continue run**
only while it remains the latest run of the same connected worker and the
worker reported that its settled state permits continuation. Older failures
keep their historical outcome without a stale retry instruction;
older workers without that classification receive general failure wording.

## Files on disk

See the [canonical data-directory layout](https://github.com/Hazer-BJTU/simplex-cpp/blob/main/docs/hub/configurations.md#directory-and-startup-configuration)
for the startup file, configuration library, session snapshots and flat headless
storage. State and memory paths follow each worker's saved configuration.

Conversation state lives in the worker's snapshot, not in the hub. The panel can
read it; nothing can replace, edit, or reset it.
Deleting an inactive session removes its directory entries, including configuration,
archives, logs and tool-created files inside it. Recreating the same ID starts
fresh. State and memory
subdirectory names may be configured with `persistence.state` and
`persistence.memory`; both are relative to `persistence.directory`, without any
additional session-ID suffix. Snapshot inspection follows the saved `state` path.
Child-path validation rejects absolute paths and lexical `..` traversal, but
does not resolve symlinks. A symlink within the session can point state or
memory outside it; these paths are not a filesystem sandbox. The operator must
trust or constrain workers with filesystem access.
After successful, failed and cancelled compact attempts, worker-owned cleanup
applies the configured count limit (5 by default) to recognized archives,
preserving the current recovery archive. Cleanup failures remain visible;
unexpected files and empty directories can remain, so limits are cleanup targets
rather than disk quotas. The hub never deletes a remote path from an event.
The old `workers/`, `events/`,
and session-ID-appending worker layouts are not migrated or read automatically.
This is an incompatible layout change: migrate standalone worker configurations
that previously set a root directory and relied on the worker appending the
session ID. Set `persistence.directory` to the session's direct root and choose
relative `persistence.state` and `persistence.memory` directories.

When a worker is connected, the panel also requests a bounded, display-only
history projection of its turns. This restores the conversation after a panel
reload or hub restart without copying the worker's full state into hub storage.
Long turns are paged, and the hub logs only small cursor markers for the replies.
The panel may evict inactive transcript/history copies to stay within its display
budget. It resets their replay cursors and request indexes; reselecting a session
recovers the events the Hub still retains. Events already evicted by the Hub
cannot be recovered, and a visible notice reports that gap. Recovery notices
survive transcript trimming and reload in a separate bounded cache (the latest
8 notices, at most 16 KiB). Worker-history truncation remains visible after a
transcript reload. Status, readiness, options and compact-result caches take
priority over incidental output, while the per-view event cache still respects
its 32-name / 4 MiB limits. These display limits do not change canonical Worker
state or approval authority.
If inactive control caches themselves keep the aggregate display budget above
40 MiB, they may also be evicted and recovered through replacement replay.

Tool IDs are the normal correlation contract. For legacy events without IDs,
the panel merges a model proposal with its next dispatch batch only when the
entire ordered batch agrees on names and arguments. Repeated calls in later
exchanges remain separate. An id-less result needs a unique unsettled id-less
proposal with the same name and, when present, matching arguments. Ambiguous
results remain separate and show a disclosure notice; the panel never guesses
by result order or attaches them to an ID-bearing call. Argument comparison is
bounded; over-budget comparisons also remain unmatched. Headless approval
counts include only unsettled prompts.

Each round fold indexes calls by display key and ID, preserving the first
retained occurrence and original presentation order. Settled calls replace a
stable array slot; only unresolved ID-less proposals enter the per-name legacy
candidate index. Model-claimed keys are tracked as responses arrive instead of
being rebuilt for every dispatch. Same-name legacy argument matching still
checks candidates and rejects ambiguity; these indexes do not weaken that
evidence requirement. Indexes belong to a single fold and are rebuilt from
retained events after replay, trimming or approval changes.

History refreshes are assembled in a separate bounded candidate and published
only after all pages agree on worker, revision, total and cursor progression.
Failed refreshes preserve the last published projection. Input `source` and
per-response `execution`/`commit_sequence` identities link history to replay;
turn positions never select a run. Continue restores its own replies without
repeating the original input. Older or unmatched history remains visible
separately with an explanation. Candidate history has its own 8 MiB retention
bound and counts toward the aggregate panel display budget.

The store maintains aggregate display bytes by changed session, including
evictions and removals. Immutable view/event-record measurements are cached by
weak identity; replacing a snapshot through the store API indexes it once.
Global open approvals reuse a sorted projection across unrelated event/log
updates. Changed previews, new prompts and settlements update that projection
before subscribers are notified, without a frame or timer delay. These caches
do not change the display budgets or approval authority.

Approvals and operator questions float over the top of the reading pane in one
bounded scrolling region. Opening, expanding, and settling a card leaves the
history viewport and composer in place. Each card slides in and fades out
independently. A settled card becomes inert before its exit starts. Countdown,
disclosure, and submission updates retain the card's identity. The gutters stay
transparent, and the floating region respects reduced-motion preferences.

Transcript scrolling keeps reader intent separate from automatic movement. It
remembers the browser's accepted scroll position instead of clearing write
ownership in a microtask. A smaller scroll range can clamp the previous position
without restoring following; a dimension change alone does not own the scroll.
Wheel/key/drag movement still takes priority when content grows in the same frame
or the reader moves beyond the new clamped position. Jump to latest supersedes
old keyboard momentum and explicitly restores following. DOM membership is
cached with local mutation invalidation; binary searches read current layout
boxes, excluding entrance translations, so geometry cannot go stale after
disclosure or resizing. Nested tool/message anchors preserve the item being read
when earlier content disappears but the anchor survives. Hiding or replacing the pane cancels pending
frames and disconnects observers; invalidated membership releases removed DOM.

## Tests

```sh
npm run typecheck   # tsc over the server, the shared protocol, the panel, the browser tests
npm test            # unit and integration tests, no build required
npm run build       # bundle the panel into web/dist
npx playwright test # the panel in a browser Playwright brings with it
npm run test:e2e    # end-to-end against build/bin/simplex_worker (skipped if absent)
```

The end-to-end tests drive the real binary through the hub and the offline mock:
a full loop with a real tool call and confirmation, cancellation while a tool
confirmation is pending, and a crashed hub whose
worker is adopted by the next hub. Set `SIMPLEX_WORKER_BIN` to test a different
build.

Prompt startup compatibility is covered by `test/e2e/prompt-inheritance.test.js`.
It checks generated and template-based configurations with inherited defaults,
explicit custom prompts, missing explicit files, and a configuration written by
v1.3.0 that still pins the removed default prompt. To also check a historical
installation containing only `coding_agent.yaml`, set
`SIMPLEX_HISTORICAL_WORKER_BIN=/path/to/v1.3.0/bin/simplex_worker` when running it.
The test does not download archives or send model requests.

To measure subagent persistence on a deterministic 201-event burst with real
file publications and fsyncs, run from `hub/`:

```sh
node test/benchmarks/subagent-persistence.mjs
# Use the same fixture against an older checkout with Hub dependencies installed:
node test/benchmarks/subagent-persistence.mjs /path/to/older-checkout
```

The report includes metadata/conversation/operation writes, broadcasts, event
handling duration, control-timer latency and maximum event-loop delay. Compare on
the same machine and filesystem; timings are measurements, not CI thresholds.
Correctness tests separately assert write counts, fixed flush deadlines, durable
receipts/policy changes, and shutdown/failure cleanup.

For delayed history replies during 500 model responses and 500 status polls:

```sh
node test/benchmarks/subagent-refresh.mjs
node test/benchmarks/subagent-refresh.mjs /path/to/older-checkout
```

This fixture uses virtual deadlines and reports query counts before and after
settlement, retained steps and whether canonical reconciliation completed.
It measures scheduling rather than wall-clock performance; regression tests also
cover stale snapshots, changing revisions, reconnects and exhausted retry budgets.

To measure panel accounting and approval selection across 80 inactive sessions,
500 model responses and 500 log updates:

```sh
node test/benchmarks/panel-view-projection.mjs
node test/benchmarks/panel-view-projection.mjs /path/to/older-checkout
```

The same fixture reports inactive-view field reads, latest-event enumerations,
retained messages and open approvals. Timings describe state/selector work on
the local machine, not DOM responsiveness or CI thresholds. Unit tests separately
check exact byte accounting through replay, snapshot replacement and both
eviction passes; browser tests verify projection reuse and immediate approval
updates without changing appearance.

To compare tool matching over 32 exchanges with 32 identified calls per
exchange, reversed results and paired omission notices:

```sh
node test/benchmarks/panel-tool-matching.mjs
node test/benchmarks/panel-tool-matching.mjs /path/to/older-checkout
```

Test-only wrappers count full-call array visits, copies of model-claimed keys
and linear membership checks while preserving native results. Both reports
include the SHA-256 of the complete presentation so behavior can be compared
alongside the work removed. The timing includes instrumentation and measures
the pure fold, not browser latency; there is no timing assertion in CI.

The scroll-work fixture runs in Chromium rather than approximating DOM layout:

```sh
npx playwright test panel-scroll.spec.ts --project=chromium
```

It reports membership-query and bounding-box counts for twenty frame-separated
input positions over 150 rounds and over 256 nested tool cards. Regression
checks bound lookup work without asserting elapsed time, and cover nested
retention/disclosure, keyboard/scrollbar input, hidden-pane restoration,
viewport clamping and content growth interleaved with upward reader movement.
Existing responsiveness tests also cover decision overlays and the actual
transcript retention limit.

The Simplex title bar owns the main horizontal divider. Worker information and
inline lifecycle confirmations use spacing rather than additional frames;
connection notices share the title bar's surface. Notices and lifecycle prompts
enter like conversation messages. Destructive actions still require an explicit
confirmation, initially focus Cancel, and return focus to their trigger on dismissal.

Overlays — menus, dialogs, popovers, tooltips, tabs — are Radix primitives, and
the reason is specific rather than fashionable: the old panel hand-wrote a focus
trap and a document-level key handler, and four of its interaction defects came
out of that one piece of code (a dialog whose initial focus landed on "hide", a
minimised dialog that reopened itself, buttons disabled forever after a failed
decision, and a trap spanning a stack of coexisting modal dialogs). Radix
supplies that machinery correctly, and the wrappers in `web/src/ui` exist so the
panel has one place where a menu looks like a menu.

The panel renders model output as markdown through `react-markdown`, which
builds elements rather than markup — so "show the model's markdown" and "never
write panel markup as HTML" are the same code path, not a trade. Inline HTML is
deliberately not parsed. Syntax highlighting is `rehype-highlight` over
highlight.js's *common* language set, which is a fixed ~50 kB gzipped of the
bundle and cannot be trimmed by configuration, because the plugin imports that
set statically. Radix and lucide together add about 42 kB gzipped on top of
that. The whole panel is ~230 kB gzipped, which for a tool that runs on loopback
is not a constraint anyone is paying for.

The panel is one page, built from `web/src` into `web/dist`, and the hub serves
that directory as its front door. There is no separate panel deployment and no
second copy of it: `npm run build` is the whole step, and a hub started without
it answers `503` with the command rather than a bare `404`.

`npm run dev:panel` runs Vite against a hub on `127.0.0.1:8800` when you want to
iterate with hot reload; the same proxy is configured for `vite preview`, which
is what the browser tests load. Both forward `/api` and the `/panel/ws` upgrade
and deliberately do **not** rewrite `Host` — see `vite.config.ts` for why
`changeOrigin` is the one setting that breaks the hub's cross-site check.

The panel's browser tests run against `test/browser/stub-hub.mjs`, a server that
speaks the panel protocol and can be told to emit an event, raise a confirmation
or restart with a new transcript epoch — none of which a real hub can be asked
to do on cue. It is deliberately not a mock of the hub's logic: ordering,
replay cursors and epochs are real, because those are what the tests are about.
It does repeat one piece of the hub on purpose: the `Origin`/`Host` check on the
panel upgrade, so that a proxy misconfiguration fails here rather than only
against the real thing.

To check the panel against a real hub and a real worker:

```sh
npm run build
node bin/simplex-hub.ts --mock --listen 127.0.0.1:8899 --data-dir /tmp/hub-check &
npm run check:panel
```

That creates a session, starts its worker, sends a message, answers the tool
approval the mock provider asks for, and prints the transcript the panel
rendered next to the hub's own counters. The browser loads the hub's own front
page over the hub's own socket — no build server in between — so it is the
deployment path being checked, not a preview of it.

### Continuous integration

Three jobs in [`.github/workflows/ci.yml`](../.github/workflows/ci.yml) cover this
package. None uses the C++ build images: those pin a compiler and Boost, carry
no Node, and are digest-pinned, so a Node install there would enter the plugin
ABI fingerprint the C++ jobs depend on.

| Job | Subject | Notes |
| --- | --- | --- |
| `hub-test` | the suite and the type checker on the declared Node floor (22.18) and the current release (24) | no C++ tree needed; drives stand-in workers over real WebSockets |
| `hub-panel` | the panel build and its browser tests | Node 24 on the host runner for privileged browser dependency installation; the build also supports the Hub's Node 22.18 floor |
| `hub-e2e` | the hub against the *staged release* worker from `portable-release` | the first workload that runs a release binary rather than a ctest executable |

Between them they also assert things a reader might otherwise assume:

- **Protocol drift.** `test/protocol-drift.test.js` parses
  `docs/core/worker-protocol.md` and fails when core adds an event, a signal, an
  input operation, or an option category the hub does not know about. A hub that
  silently rendered a new event as "unknown" would otherwise stay green.
- **Protocol constants.** `test/protocol-constants.test.js` fails if the hub's
  announced version, the version stamped on every panel message, and
  `shared/protocol.ts` ever disagree — and fails if a panel module writes a
  version down instead of importing it, which is how the old panel's copy
  drifted.
- **Panel integrity.** `test/panel-assets.test.js` checks that the entry
  document references only files that exist, that every relative import in the
  panel resolves, that both theme token sets declare the same names, and that
  nothing writes markup as HTML.
- **Panel accessibility.** `test/browser/panel-contrast.spec.ts` computes
  contrast from the rendered page in both themes, using the browser's own colour
  parser and the WCAG formula, and audits the structure a screen reader needs:
  a name on every control, one `h1`, no skipped heading level, landmarks, and no
  icon that says nothing.
- **The panel in a browser.** `npx playwright test` builds the panel, serves it
  through `vite preview` against a scripted hub, loads it in the browser
  Playwright installs, and fails on a console error. A separate CI step starts
  the real hub and asks *it* for `/`, because a preview server cannot notice a
  hub whose static root and build output disagree.
  The interaction suite is the one that matters most for review: each of its
  tests closes a numbered defect from the plan, and most are written so that
  they fail against the behaviour the old panel had.
- **The panel's own store.** `test/panel-store.test.js` covers the behaviours
  the rewrite deliberately changed — a replayed transcript is merged rather than
  substituted, a session list never deletes what it omits, a new transcript
  epoch resets the cursor, a log tail replaces rather than appends, and a
  refused input goes back to the composer. It needs no browser because the
  store is the vanilla Zustand store: no React, no DOM.
- **The transcript's derivations.** `test/panel-transcript.test.js` covers the
  two pure modules that read what the worker sent: `rounds.ts`, which decides
  what belongs to which turn, and `toolOutput.ts`, which reads the structure out
  of a tool result's prose. Its fixtures use the payload shape a real session
  produced, not the shape the protocol document describes — the two differ for
  tool results, and reading only the documented one shows no output at all.
- **What the command palette offers.** `test/panel-palette.test.js` checks the
  entries as a function of the store's shape — no "cancel the run" when no run
  is active, no per-session entries when no session is selected — because the
  offer is the interesting part, and a command that exists and then refuses is
  worse than one that is not there.
- **No markup from untrusted text.** `test/panel-assets.test.js` scans the panel
  for `innerHTML` and its relatives, `dangerouslySetInnerHTML` included,
  and fails if a raw-HTML plugin is added to the markdown renderer. The
  behavioural half of the same claim is the browser test that feeds a model
  response a `<script>` tag and a `javascript:` link and asserts neither becomes
  an element.

Not covered by CI: a real provider (the offline mock stands in), `wss` and
reverse-proxy behaviour, long-running sessions, and operating systems other than
the runner's Ubuntu.

## Documentation

- [docs/hub/hub-protocol.md](https://github.com/Hazer-BJTU/simplex-cpp/blob/main/docs/hub/hub-protocol.md) — the panel/API protocol.
- [docs/hub/worker-adapter.md](https://github.com/Hazer-BJTU/simplex-cpp/blob/main/docs/hub/worker-adapter.md) — how the hub implements
  the worker protocol, requirement by requirement, including the parts it
  deliberately leaves to the deployment.
- [docs/core/worker-protocol.md](https://github.com/Hazer-BJTU/simplex-cpp/blob/main/docs/core/worker-protocol.md) — the worker
  contract itself, which remains authoritative.

## Security notes

- A payload channel is an approval authority: anyone who can send a payload can
  select `confirmation.mode: approve` and authorize every tool call that needs
  confirmation. The hub defaults to a loopback listener, refuses a non-loopback
  listener without `panel.token`, and refuses cross-origin WebSocket upgrades.
- The hub has no user accounts or roles. One shared token guards the browser
  surface. That token also permits editing launch commands executed by the Hub
  host; treat it as an administrative credential. For anything beyond a trusted machine, put an authenticating reverse
  proxy in front and keep the hub on a private interface.
- `wss://` is not implemented; terminate TLS at the proxy.
- Worker session tokens are bearer credentials stored in `hub.json` and in the
  generated worker configuration. Treat `<dataDir>` as sensitive.
- The hub cannot prove that a payload was admitted, executed, or persisted. It
  shows what it observed and marks the rest unknown, and it never resends
  automatically.
- The strongest boundary here is the container, not the token. An unmounted
  disposable container can be discarded, but `/data` and workspace mounts
  survive it and remain writable according to their mount permissions.
  `run_command` is `require_confirm`, so every command is shown in
  the panel before it runs — but a confirmation is a decision, not a sandbox.

## Troubleshooting

| Symptom | Likely cause |
| --- | --- |
| A session shows *worker not connected* forever | wrong `worker.bin`, missing `plugins/` next to the binary, or a startup failure visible in the Process → Logs tab |
| `cannot spawn ... ENOENT` | `worker.bin` does not exist; check the path after path resolution |
| The worker starts and exits immediately | the provider profile is missing a credential (`MODEL_API_KEY`), or another worker already owns the session lock |
| A confirmation is denied with "identity mismatch" | a worker the hub does not know opened a confirmation for that session; check the event connection log |
| A confirmation is denied after ~15 s | the event connection never identified the worker; check that the event socket reconnected |
| Log lines are missing in the panel | older records are evicted; oversized newest records keep a UTF-8 prefix and truncation notice within `limits.logRingBytes` (minimum 64 bytes, default 256 KiB). The best-effort `sessions/<session>/logs/worker.log` can retain a longer prefix; inspect `log_truncated_bytes`, `file_log_dropped`, and `file_log_failed` |
| The panel returns 401 | `panel.token` is set; supply it with `?token=...` in the URL once |


The message composer places **Model** beside **Confirm**. It fetches the connected
worker's model options once and caches the advertised choices for that worker
ID. Selections travel in the next message, continuation, or compact payload;
they never mutate an active run through a signal. A new worker gets a new cache.
An explicit `input_rejected` with `code: "invalid_options"` refreshes the options
and restores the provider's effective selections; ordinary input failures do
not refresh them. The header no longer exposes Status or Options buttons.


A small usage line above the composer shows only the latest model response's
prompt tokens, generated tokens, and cache-hit percentage (`cache_hit / prompt`,
or zero for an empty prompt). Counts use decimal K/M/B units with one fractional
digit. Responses without cost leave the previous usage visible; counts are not
accumulated. Per-turn counters and raw protocol events are not part of the
conversation. Open the independent **Inspector** for worker identity, process,
connection and replay diagnostics; tool arguments/results and error causes
remain available in their own disclosures.


The confirmation trigger has a fixed width. Its label changes from Confirm to
Approve (red) or Deny (amber), so the active policy stays visible without adding
a warning row below the composer or changing the input area's height.

The composer header places an eight-segment request-size meter at a fixed
position immediately to the right of the Message/Command badge. It is based on the
last response's prompt plus generated tokens (cache hits are already included
in prompt). Each segment spans 128K = 131,072 tokens; the scale ends at 1M =
1,048,576 tokens. Completed bands are filled, the current band is proportional,
and the display remains full above 1M. The adjacent fraction identifies the
current band; zero belongs to the first band with an empty meter. This fixed
visual scale is not the provider's context-window limit. Numeric token counts
continue to use decimal K/M/B units.

## Worker remote tool requests

The hub binds a second WebSocket listener at `toolRequests.host:toolRequests.port`
(default port `8801`; empty host inherits `listen.host`). Port `0` selects an
ephemeral port, useful for embedded instances and tests. A nonzero tool port must
differ from the main port. This listener serves no panel, REST API, event stream,
or confirmation route. Deployments must make it reachable from workers; the
A managed Docker launch profile uses the same `worker.connectHost` for both ports.

New worker configurations include the optional `hub_remote_call` mapping by
default. Set `worker.hubRemoteCall: false` to disable it for new sessions. It contains the actual tool port,
`/agent/<session>/tools`, the session token, and `timeout_ms`. An enabled worker
exposes the five bundled tools unless the worker configuration selects a
complete ordered list under `hub_remote_call.tools`. The list is fixed at
worker startup. An empty list selects no remote tools.
On restart only an existing mapping's URL/token is refreshed. Its timeout and
unknown fields are preserved; an absent mapping remains disabled even if hub
defaults change. A missing timeout in an enabled mapping is filled from hub
settings. A template launcher may also use `{tools_endpoint}`.

In a worker profile saved through **Configurations**, you can mix builtins,
inline declarations and entries such as `- schema_file: computer-use.yaml`.
The Hub resolves each file relative to its bundled `schemas/` directory
(`dist/schemas/` in the npm package). It validates the reference on save
and inserts the file's declarations in order when creating a session
snapshot. The profile keeps the reference. Local, Docker and SSH workers
receive the expanded list. Restarting a session reuses its snapshot.
See [tool file requirements](../docs/reference/worker-settings.md#declare-a-hub-tool-at-startup).

A worker appends a route such as `files/read` to the URL pathname, opens one
connection, sends one `tool_request`, and receives one `tool_response`. The `plan/read` and `plan/replace` routes operate on the current session plan
after verifying the live worker and active run. The `ask_user/ask` route
publishes one question to the panel and holds the request open until an
answer, the declared deadline, or a cancellation; a timeout is returned as a
normal result, and pending questions live only in Hub memory. A headless
worker has no panel to answer it, so its `ask_user` call is rejected with
`not_implemented` immediately. Unknown routes receive `not_implemented`. Plans are saved atomically in the session root and pushed to
the panel, which offers a Plan tab beside Conversation only when the plan is nonempty. See the complete
[worker protocol](https://github.com/Hazer-BJTU/simplex-cpp/blob/main/docs/core/worker-protocol.md#remote-tool-requests).

For [startup declarations](../tools/intrinsic/toolsets/hub_remote_call/README.md#choose-tools-at-startup),
the worker prefixes the configured route with `declared/`. Register a handler
with `declare` in `src/worker/tool-routes.ts` and return ordered records via
`RemoteResultBuilder` or a single typed `content` part. The Hub implements
`session/info`, `plan`, `subagent/clean-fork`, `subagent/send` and
`subagent/receive` in this namespace. Generic receive only lists and previews.
Local file export and the operator wait use the native worker adapters.
No capability lookup occurs at startup. Every unsupported route is explicitly
rejected with `not_implemented`, including when an older Hub receives a new binding.

`src/worker/tools.ts` owns authentication, framing, resource bounds, and shutdown.
`src/protocol/tool-requests.ts` owns envelope validation and the dispatch boundary.
Future operations must add explicit route registration, live-worker/operation
authorization, argument validation, response types, and tests at that boundary;
they must not derive executable commands or filesystem paths from route strings.
The session token alone is insufficient for plan operations: worker/run identity
is verified using the event connection. There is no implicit retry, replay cache,
confirmation bypass, or durable remote-call queue.

## Desktop access

Read the [computer use tutorial and complete worker YAML](../docs/deployment/computer-use.md)
before creating a session. The npm package includes this guide at
`dist/docs/deployment/computer-use.md`. Desktop access requires the Hub and
worker from v1.5.0 or later. The v1.4.2 worker can silently load just the five
original remote tools. Check the actual tool catalogue even when versions match.

Use an isolated interactive desktop. Each approved session can read the
primary display, transmit screenshots to its configured vision provider and,
with input enabled, operate the focused desktop applications. Protect the
panel, session credentials, Hub data and the desktop account. Headless subagents cannot call these
routes. Other processes with file access can still read the PNGs.

1. Install optional dependencies into the trusted Hub data directory. Replace
   the prefix below if you changed `dataDir`. The Hub loads only this installation
   in a short-lived helper process. No native code is loaded in the Hub itself.

   ```sh
   npm install --prefix "$HOME/.simplex/hub/computer-use" --ignore-scripts --no-save robotjs@0.9.1 pngjs@7.0.0
   ```

2. On a Hub with per-session permissions, merge the following into
   `hub.config.jsonc`, remove any previous `allowedSessions` entries and
   restart the Hub once. Anyone with panel access can grant desktop
   access up to these device limits. Disable either device here to
   prevent its use by every session.

   ```json
   {
     "computerUse": {
       "enabled": true,
       "authorization": "session",
       "permissions": {"mouse": true, "keyboard": true}
     }
   }
   ```

   Existing installations default to `"authorization": "allowlist"`.
   They grant access by exact ID in `allowedSessions`, including when
   an ID is reused. The panel shows that policy read-only. Session mode
   starts each new session with no grant. It stores permissions in
   `hub.json` and removes them with the session.

3. A local worker reads the same absolute PNG path. For Docker, SSH or a
   custom command launcher, share the dedicated cache directory in advance
   and set `computerUse.screenshotDirectory` on the **launch profile** to
   the absolute path visible to that worker. For example, mount the cache
   read-only at `/mnt/screens` and set
   `"computerUse": {"screenshotDirectory": "/mnt/screens"}`. The Hub does
   not create mounts, transfer files or check remote readability. Share only
   between mutually trusted workers. Separate deployments and mounts isolate
   trust domains. Never mount the entire Hub data directory. Verify that
   the worker account can read private files inside the mount.

4. The seeded worker YAML already selects `modality_assist` and
   `hub_remote_call` under `tools.intrinsic`. Enable the commented
   `modality_assist_model` selector and remote-call mapping. Set the
   vision profile, retain the builtin entries you use and append
   `- schema_file: computer-use.yaml` under `hub_remote_call.tools`.
   This adds both desktop declarations. The v1.5.0 Hub requires those
   declarations inline as described in the tutorial.
   In **Create a session**, select the saved launch and worker files.
   Check **Allow desktop observation** only, then create the session
   and start its worker. Changing either selector resets the grant. A bound
   managed allocation retains its configuration even after a restart.

5. Keep confirmation on Ask. After a text turn, [verify the registered
   tools](../docs/deployment/computer-use.md#verify-the-first-run)
   include `computer_observe`, `computer_act` and `modality_assist`.
   Observe a test window and read it through the auxiliary model before
   granting mouse and then keyboard access. The header shows active access.
   Stop and disconnect the worker, open **More actions → Computer Use**,
   edit the devices and choose **Save changes**. Start the worker again.
   Clear observation to revoke all three permissions. Edits preserve the
   worker snapshot and require no Hub restart.

   Cancel the run in the panel to revoke access for that run. Already
   dispatched input cannot be undone. Cancellation, disconnect and timeout
   stop new input steps. A native key or button press already in progress
   gets two seconds to complete its release. If the helper stalls, the
   Hub terminates it and suspends desktop access. Check for held keys
   and buttons before restarting.

Use an interactive Windows login, macOS with screen recording and accessibility
permissions, or an X11 session with `DISPLAY`, X11 and XTest libraries and
`xrandr` on the Hub's PATH. On X11, select a primary output when multiple
outputs are active. A single active output is unambiguous. The helper refuses
unverified layouts, panning and non-identity output transforms.
The helper needs the RobotJS prebuild for that platform. Wayland is unsupported.
On Windows the Hub starts each desktop helper with `HIGHDPIAWARE` so capture
and pointer input agree on a scaled display. Leave Windows scaling as configured.
The v1.5.0 Hub predates this fix.
Verify display scaling, keyboard layout and input permissions on a test
window first. The desktop may change focus after a screenshot. Avoid entering
secrets since tool arguments and analysis text can appear in history.

`computer_observe({})` returns the frame ID, PNG path, pixel dimensions and
`coordinate_space`. The helper scales the image proportionally before encoding.
By default a 3840 × 2160 desktop yields a 1280 × 720 PNG. Call `modality_assist`
with `path: ["<returned path>"]` and ask for the target center in the frame's
coordinate space. Each call sends the selected files to the auxiliary endpoint
without another confirmation. Only the text result enters the driver's history.
Treat on-screen text as untrusted.

The bundled tools use `normalized` coordinates. Each axis runs from 0 to 1000
in integers, with the origin at the top left and the center at (500, 500).
For detail, observe again with the latest `frame_id` and a `region` such as
`{"left":250,"top":250,"width":500,"height":500}`. The helper captures the
central half of each axis from the desktop. Use the crop's own 0–1000 range
for the next operation. Older snapshots without `coordinate_space` still use
PNG pixels. Create a new session with the updated bundled declarations to
use normalized coordinates.

Frame age starts when the helper samples the desktop.
Encoding and file publication count against the input deadline. A result
with `frame_expired` set to true can still be inspected while the PNG is
retained. Capture a fresh frame before cropping or acting.

Pass the latest `frame_id` to `computer_act` for one move, click, double
click, scroll, key chord or text input. Use printable ASCII on X11 and
single UTF-16 units on Windows and macOS. The result distinguishes input
dispatch from application success. A change of primary display after a
pointer move stops the click and reports `click_dispatched: false`.
Verify the new full screenshot. After
an expired frame, missing reply or failed capture, observe again before
acting. Never retry a click automatically.

Only one run can own the desktop at a time. Images are private temporary
files below generated session and run directories, bounded to 8 MiB each
for two-image comparisons. Use the same OS identity or provision matching
file access for the reader. The Hub removes the oldest images at capacity,
expires them on a timer and releases the cache on run completion, cancellation,
disconnect or shutdown. A busy file counts against the cache limits until
removal succeeds. The Hub retries on its cleanup timer and at shutdown.
On enabled startup it discards orphaned frames.
Dedicate the cache to one Hub. Restored paths should be considered expired.

## Headless delegation

The Hub supports clean-fork/send/receive remote routes for directly owned headless
workers. Each child uses a flat `<dataDir>/subagents/<generated-id>/` root, an
independent operator-controlled ask/deny/approve policy, and a bounded primary
conversation projection. It retains no event transcript or reasoning/tool history.
Parent process shutdown/crash cascades; socket disconnect alone preserves the
family. Confirmed child shutdown deletes its persistence. Clean-fork shares any
explicit external workspace and is not a sandbox. The optional C++ `hub_remote_call`
toolset exposes trusted fork/send/receive operations. Unknown launch ownership
retains data and quota; cleanup retries are bounded, with authenticated operator
diagnostics and lifecycle-bound recovery for retained children.
See the [complete subagent contract](../docs/hub/subagents.md) for configuration snapshots,
launch support, request deduplication, recovery and cleanup limits.


Worker persistence templates now select `backend: sqlite` for new empty sessions.
`worker.persistence.backend` selects `sqlite` (default) or `json` for generated
configurations. Existing saved worker configuration remains authoritative.
New local templates use `management.executable` (default `simplex` on PATH) for
both run and manage. Fresh native API sessions with SQLite persistence use the
router beside `worker.bin`. Their target allocations live under `<dataDir>-workers`;
existing saved launch files and JSON API paths keep their prior policy.
Managed `simplex manage read_state` returns complete decoded state from either
backend; Hub never reads SQL. Inspector bounds only its rendered preview.
Migration/export and archive browsing are not available. Legacy local profiles
can inspect JSON; use a managed launcher for SQLite inspection.

### Message skills

Store predefined instruction YAML in `<dataDir>/skills/`. The panel's **Skills**
picker replaces the former attachment control and inserts `@{skill:ID}` at the
caret. References support keyboard completion, preview, direct editing, and
explicit snapshot refresh. Send expands them in place into ordinary user text;
worker changes are unnecessary. The packaged examples live in `schemas/skills/`,
where `code-review.yaml` also serves as the authoring template. See the
[skill library reference](../docs/hub/hub-protocol.md#predefined-skill-library)
for the format and expansion limits.

### Subagent navigation

The sidebar keeps ordinary sessions in their own list. A separate, initially
collapsed **Subagents** section groups descendants by root session and puts the
selected family first. Nested descendants remain flat and identify their direct
parent. Missing parents do not hide their children. The section scrolls
independently and uses at most 45% of the sidebar height.

A main session's subagent count opens and focuses its family. Pending approvals
remain visible both beside that count and in the collapsed section header.
Background updates do not automatically expand the section or move focus.
Selecting a subagent opens the existing lifecycle and safety-policy view;
approval handling and worker lifetime rules are unchanged.
