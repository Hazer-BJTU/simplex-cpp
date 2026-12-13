# Launch profiles

Select a launch JSONC file in **Configurations** to tell the Hub where to run
`simplex manage` and `simplex run`. The Hub seeds `configs/launch/local.jsonc`
and `docker.jsonc` on first use. Select the saved file when creating a session.

## Local worker

Use the seeded `local` profile for a worker on the Hub host. This complete
example uses explicit directories. Set `cwd` to an existing directory and
choose a writable allocation root.

```json
{
  "management": {
    "target": {"kind": "local"},
    "executable": "simplex",
    "cwd": "/tmp",
    "env": {},
    "root": "/srv/simplex/allocations"
  },
  "worker": {"threads": 2}
}
```

## Paths and ownership

For a local Windows worker, use a drive-qualified or UNC allocation directory
and `simplex.exe` on PATH or by absolute path. Spaces and Unicode characters
are passed as literal arguments. The default SQLite API launcher accepts an
empty or ordinary relative `launcher.cwd`. Drive-relative paths such as
`C:work` and rooted paths such as `\work` are rejected before allocation.
On a Windows Hub, the explicit management `cwd` must also specify its
drive or UNC share, including for Docker and SSH transports. Those profiles
use POSIX paths on their targets. On Windows, provision the Hub data directory with a private
inheritable ACL before startup; the manager checks permissions on worker
allocations. [PowerShell development setup](https://github.com/Hazer-BJTU/simplex-cpp/blob/main/hub/README.md#windows-local-development)

The Hub flushes each allocation reference before publishing it by rename in
the same directory. POSIX systems also flush the containing directory. On
Windows, directory-entry durability after a power loss depends on the filesystem.

| Management field | Required value or default | Location and effect |
| --- | --- | --- |
| `target.kind` | Required: `local`, `docker`, or `ssh` | Selects the execution transport for both commands. |
| `executable` | Required; templates use `simplex` | Name on the **target** PATH or absolute path to the installed router. |
| `root` | Required absolute target directory | Each session gets an allocation beneath it. The seeded local profile uses `<dataDir>-workers`; local roots and Hub data must be disjoint. |
| `cwd` | Required absolute Hub directory | Working directory of the local process, Docker CLI or SSH client. The templates use the Hub user's home. |
| `env` | Required object; usually `{}` | String overrides for the Hub-side invocation. Optional profile-level `env` entries override matching keys. For Docker and SSH, provision model credentials in the target environment. |
| `timeoutMs` | 30000 ms | Deadline for management requests. |

The Hub saves the chosen target and allocation identity. Use a new session to
switch a bound target. Inspect saved state through the target-side manager.
[Management commands](cli.md#manage-worker-storage)

## Docker target

Start with the seeded Docker profile. For the Linux host-network deployment,
the following fragment replaces its `worker.connectHost` field:

```json
{"worker": {"connectHost": "127.0.0.1"}}
```

Keep `management.target.kind: "docker"`. The required `target.command`,
`target.args`, and `target.container` in the template are `"docker"`, `[]` and
`"simplex-worker"`. The args are global Docker CLI options. The template uses
`/var/lib/simplex/allocations` **inside the retained container** and advertises
`172.17.0.1` for bridge networking. Choose an address reachable from your
container. For SSH, the corresponding required transport fields are `command`,
`args` and `host`. [Docker deployment example](../deployment/hub.md#run-a-docker-worker)

Docker `management.target.preflight` defaults to `enabled: true`,
`timeoutMs: 5000`, `container: true`, `executable: true` and
`endpoint: {"enabled":true,"channels":["events"]}`. These checks inspect container
status, the installed command and the advertised address. Endpoint channels can
include `events`, `confirm` and `tools`. A successful check of the address still
requires a working network route.

## Screenshot directory for computer use

Before creating a session, follow the
[computer use tutorial](../deployment/computer-use.md#prepare-storage-and-profiles-before-creating-a-session).
For [desktop access](hub-settings.md#computer-use) the Hub writes PNGs to
its dedicated cache. A local worker reads them at the same path. Docker,
SSH and custom command launchers require a shared directory. Add this
fragment to the launch profile after making that directory available on
the worker target.

Docker and SSH use absolute POSIX paths. Local workers and custom commands
use the Hub platform's path convention. On Windows specify a fully qualified
drive path such as `D:/screens` or a UNC path such as `//server/share/screens`.
The following example maps a Docker share.

```json
{"computerUse": {"screenshotDirectory": "/mnt/screens"}}
```

For example, when creating a retained Docker container, add
`--mount type=bind,src=/srv/simplex/screenshots,dst=/mnt/screens,readonly`
and configure the Hub to use `/srv/simplex/screenshots`. Create the host
directory first. The worker needs permissions to read the Hub's private
files. Use a separate cache per trust domain. Read-only access still allows
reading other sessions' files on the same mount. Never share the entire Hub
data directory. A launch profile only maps paths and cannot grant desktop
access. Use a new session to apply changes to a saved launch snapshot.

## Worker and network settings

| Profile field | Default | Use |
| --- | --- | --- |
| `worker.threads`, `worker.args` | 1, `[]` | Execution threads and extra argument strings. The manager supplies the config path. |
| `worker.connectHost` | Empty | Advertised hostname/IP. Empty derives it from the listener, using loopback for a wildcard bind. |
| `endpoints.events`, `confirm`, `tools` | Derived | Per-channel WebSocket origins with optional proxy path prefixes. Hub appends the session route and token. |
| `worker.stopTimeoutMs` | 15000 ms | Wait for graceful worker shutdown. |
| `worker.sigtermGraceMs`, `sigkillGraceMs` | 5000, 2000 ms | Local supervisor grace periods during escalation. Remote ownership must be confirmed separately. |

Use **Validate** and the endpoint preview in **Configurations**, then start an
ordinary session to verify target access. Keep the retained container available
through worker stop and allocation retirement.
