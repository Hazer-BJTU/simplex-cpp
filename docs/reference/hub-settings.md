# Hub settings

The Hub reads `hub.config.jsonc` in its data directory (default
`~/.simplex/hub`). Use `simplex-hub --data-dir DIR` to choose a root or
`--config FILE` to select a file explicitly. The CLI writes a compact file on
first startup if needed. An explicit `--config` path must already exist.
Settings are applied in order: built-in defaults,
file, then CLI overrides. Restart the Hub after editing the file.

## Listeners and access

This complete startup file changes the main port while preserving loopback access:

```json
{
  "listen": {"host": "127.0.0.1", "port": 8900},
  "toolRequests": {"port": 8901}
}
```

| Field | Default | Use |
| --- | --- | --- |
| `dataDir` | `~/.simplex/hub` | Hub-owned library, session metadata and logs. Explicit file paths resolve against the config directory; CLI path arguments resolve against the invoking shell's directory. |
| `listen.host`, `listen.port` | `127.0.0.1`, 8800 | HTTP panel/API and worker event and approval sockets. |
| `panel.token` | Empty | Shared operator credential. A non-loopback main listener requires a nonempty token. |
| `toolRequests.host`, `port` | Main listener host, 8801 | Remote-tool listener. Choose a distinct port. |
| `toolRequests.timeoutMs`, `questionTimeoutMs`, `maxConnections` | 120000 ms, 1800000 ms, 128 | Remote request deadline, operator question deadline, and concurrent connection cap. |
| `forceKillProcessGroup` | `false` | Allow force-stop to target the local process group, including descendants. |

Use TLS termination and protect access when exposing listeners outside a
trusted local network. A worker's advertised address belongs in the
[launch profile](launch-profiles.md#worker-and-network-settings).

## Configuration editor

To enable **Open** on configuration file rows, merge this setting
into `hub.config.jsonc` and restart the Hub:

```json
{"panel": {"editor": {"command": "code", "args": ["--reuse-window", "{file}"]}}}
```

Choose a graphical editor available to the **Hub process**. Each entry in
`args` is one argument. The Hub replaces `{file}` with the saved file's path.
Omitting `args` passes just that path. The command runs on the Hub host under
its account.

On Windows, use `code` when VS Code's `bin` directory is on the Hub's `PATH`,
or set `command` to the full path to `code.cmd` or `Code.exe`. Enter the path
as one JSON string, including any spaces. The Hub supplies the quoting.
It uses the system `cmd.exe` for `.cmd` and `.bat` launchers. Their arguments
must fit on one command line of up to 8,191 characters after quoting.
With WSL, verify the editor command works in that environment.
Leaving `panel.editor` unset keeps downloads and uploads available for remote
browsers or headless hosts.

## Panel background

Merge this fragment into the Hub startup file, retaining any existing panel token:

```json
{"panel": {"background": {
  "image": "./assets/background.jpg", "size": "cover", "position": "center",
  "opacity": {"light": 0.12, "dark": 0.08}
}}}
```

`image` is a local static PNG or JPEG relative to the startup file (up to 8 MiB
and 33,554,432 pixels). An empty path disables it. `size` defaults to `cover`
and also accepts `contain`, `auto`, or one/two dimensions in px or percent.
`position` defaults to `center` and accepts an edge or corner such as `top right`.
Each opacity accepts a number from 0 to 1 or a light/dark pair. Defaults are
0.12/0.08 for `opacity`, 0.6/0.6 for `toolCardOpacity`, and 0.3/0.45 for
`frameOpacity`. The Create a session and Configurations dialogs use the same
frame opacity as the surrounding panel when the current theme shows a wallpaper.

## Computer use

Desktop access defaults to off. Use an isolated desktop and a trusted panel.
Follow the
[computer use tutorial](../deployment/computer-use.md)
to install the optional RobotJS and PNG modules and declare the two remote
tools. This example lets panel operators authorize observation and mouse
control for individual ordinary sessions. Keyboard input remains unavailable.

```json
{
  "computerUse": {
    "enabled": true,
    "authorization": "session",
    "permissions": {"mouse": true, "keyboard": false},
    "frameTtlSeconds": 60,
    "screenshots": {
      "directory": "",
      "maxEdge": 1280,
      "maxFrames": 20,
      "maxBytes": 134217728,
      "ttlSeconds": 600
    }
  }
}
```

| `authorization` | Who can use the desktop |
| --- | --- |
| `allowlist` (default) | Only ordinary sessions named in `allowedSessions` (default `[]`). A reused ID gets the same access. The panel can display this policy. |
| `session` | Only explicitly granted sessions. Omit `allowedSessions` or set it to `[]`. Every panel operator can grant access within the host's device limits. |

In session mode, choose **Allow desktop observation** in **Create a session**.
Mouse and keyboard are separate options. New sessions start with no grant
unless you opt in. Use **More actions → Computer Use** to inspect access.
Stop and disconnect the worker before editing. Clear observation and save
to revoke access. The Hub persists grants across restarts in `hub.json`.
Deleting a session also deletes its grant. Headless workers cannot use the
desktop. Only host settings require a Hub restart.

An empty directory selects `<dataDir>/cache/screenshots`. Relative paths
resolve against the Hub startup file. On Windows use a relative directory
or a fully qualified drive or UNC path. A current-drive path such as
`/screens` or a drive-relative path such as `D:screens` is ambiguous.
Use a dedicated directory, separate
from worker storage. [Launch profiles](launch-profiles.md#screenshot-directory-for-computer-use)
map the same files to a different path on the target. The Hub sends text
references. When the driver calls `modality_assist`, that tool sends the
selected PNGs to the configured vision provider in a separate request.

`screenshots.maxEdge` limits the longer side of every PNG in pixels. Use a
positive integer. The default of 1280 fits a 3840 × 2160 screen into
1280 × 720. The helper preserves the aspect ratio to the nearest pixel
and leaves smaller images at their captured size. It can shrink the image
further to fit the 8 MiB per-file limit. For small text, request a
[fresh crop](../deployment/computer-use.md#coordinates-and-detail) or
raise the limit and restart the Hub.

Grant mouse and keyboard access separately. Only the latest unexpired
frame can authorize one action or a crop. The input deadline starts at
capture. File retention starts at publication and can outlast that window
for before-and-after comparisons. Busy files count against capacity until
the Hub can delete them. Cancel the run to release the
desktop and clear its temporary images. Review sensitive actions and avoid
typing credentials. Tool arguments and text results can remain in history.

## Resource limits

Use positive integer counts or byte sizes unless indicated. For example,
`{"limits":{"logFiles":3},"subagents":{"maxChildren":2}}` keeps three worker
log files including the active file and limits each parent to two direct children.

| Keys under `limits` | Default | Controls |
| --- | --- | --- |
| `transcriptEvents`, `transcriptBytes` | 5000, 32 MiB | Per-session in-memory event retention. |
| `logLines`, `logRingBytes` | 500, 256 KiB | In-memory worker log retention. |
| `logBytes`, `logFiles` | 8 MiB, 2 | Disk log rotation size and file retention. |
| `maxMessageBytes` | 32 MiB | Worker message and request-body ceiling. Individual routes may impose smaller caps. |
| `pingIntervalMs`, `confirmIdentityHoldMs` | 30000, 15000 ms | Worker heartbeat interval (0 disables) and maximum wait to verify an approval's worker identity. |

| Keys under `subagents` | Default | Controls |
| --- | --- | --- |
| `maxLive`, `maxChildren`, `maxDepth` | 16, 4, 3 | Live children across the Hub, per parent and maximum delegation depth. |
| `startupTimeoutMs` | 30000 ms | Time allowed for child startup. |
| `maxReceipts`, `receiptTtlMs` | 200, 3600000 ms | Retained operation receipts and their lifetime. |
| `conversationBytes` | 1 MiB | Bounded primary conversation per child. |

Subagent limits are positive integers. The maxima are 128 live children, 32
direct children per parent, depth 16 and 1000 receipts. The conversation budget
must be at least 4096 bytes. Worker log ring capacity starts at 64 bytes.

Verify the resolved listener in Hub startup output. See the
[Hub startup template](https://github.com/Hazer-BJTU/simplex-cpp/blob/main/hub/hub.config.example.jsonc)
and [subagent limits](../hub/subagents.md#resource-configuration).
