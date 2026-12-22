# Computer use with screenshot references

Start with an isolated desktop and an empty test window. This guide lets one
session inspect the Hub's primary display, then enables one input device at a
time. The worker receives a temporary PNG path. When the driver calls
`modality_assist`, the worker sends the image to the selected vision provider
in a separate conversation. The driver sees the analysis in text. Screenshot
paths, tool arguments and analysis can remain in session history.

**Hub version.** Use a Hub build with session permissions in **Create a
session** and support for [bundled tool files](../reference/worker-settings.md#declare-a-hub-tool-at-startup).
For proportional scaling and normalized coordinates, use a Hub build with
`coordinate_space` in `dist/schemas/computer-use.yaml`. On older Hubs,
omit `maxEdge` from the example below and use PNG pixels.
You can keep the v1.5.0 worker. The v1.5.0 Hub requires the
[session ID allowlist](../reference/hub-settings.md#computer-use) and the
two entries from `dist/schemas/computer-use.yaml` inline under `tools`.

## Check both installations

Use the [package installers](../getting-started/installation.md#install-the-hub-and-worker)
for Hub and worker v1.5.0 or later, or follow the [local build guide](../building/local.md).
The v1.4.2 worker can start while ignoring `hub_remote_call.tools` and loading
only the five original tools. Verify the tool catalogue below.

**Scaled Windows displays.** Use a Hub build containing the Windows DPI fix.
The v1.5.0 Hub can capture only the upper-left part of the desktop and click
past the target. The fix applies to the Hub's desktop helper only. You can
keep the v1.5.0 worker.

Install the complete tree, including the router, worker, manager, plugins,
schemas and prompts. In the launch profile use the absolute path to this
installation's `bin/simplex` or `bin/simplex.exe` for `management.executable`.

## Prepare the desktop host

Use a dedicated interactive account and a trusted panel. Remove sensitive
content from view. Screen text may contain misleading instructions. A session
with keyboard access can operate applications with your desktop privileges.

- **Windows** — Run the Hub in the signed-in user's desktop session. Provision
  private inheritable ACLs on the Hub data directory and any separate cache.
  In folder security settings verify that the Hub account can create and
  delete files, the intended reader can traverse and read them, and unrelated
  accounts have no inherited access. Test in an ordinary window. Elevated
  windows and the secure desktop can reject input. The Hub requests DPI
  awareness for each desktop helper at launch. Keep Windows display scaling
  as configured. The Hub handles the conversion to desktop coordinates.
- **macOS** — Grant the app launching the Hub screen recording permission
  under Privacy & Security. Grant Accessibility when enabling input. Restart
  the app if prompted. The worker can run on a separate supported target.
- **Linux X11** — Use the intended session's `DISPLAY` and X authorization.
  Install X11, XTest and `xrandr` on the host (on Ubuntu, `libx11-6`,
  `libxtst6` and `x11-xserver-utils`). Check `xrandr --current --verbose`.
  With several active outputs choose a primary in display settings, or run
  `xrandr --output DP-1 --primary` with the correct connector name. A sole
  active output is unambiguous. Unverified layouts, panning, non-identity
  transforms and Wayland are unsupported.

For the default Hub data directory, install the optional desktop modules
with the same Node.js installation that starts the Hub. For a custom
`dataDir`, change the prefix to its `computer-use` subdirectory. The
installation needs a RobotJS prebuild for the host. On Windows PowerShell
use `npm.cmd` if required by your script policy.

```sh
npm install --prefix "$HOME/.simplex/hub/computer-use" --ignore-scripts --no-save robotjs@0.9.1 pngjs@7.0.0
```

## Prepare storage and profiles before creating a session

1. Configure the host once. Merge the following into `hub.config.jsonc`,
   remove any old `allowedSessions` list and restart the Hub. Keep existing
   listener and authentication settings. Use `session` only with trusted
   panel operators. Anyone with panel access can grant desktop access up
   to these device limits. Set either device to `false` to prohibit it
   across all sessions. New sessions start with no grant.

```json
{
  "computerUse": {
    "enabled": true,
    "authorization": "session",
    "permissions": { "mouse": true, "keyboard": true },
    "screenshots": { "directory": "", "maxEdge": 1280 }
  }
}
```

2. The empty directory selects `<dataDir>/cache/screenshots`. Local workers
   normally read the same absolute path. For Docker or SSH, configure a
   dedicated shared folder first. For example, set the Hub directory to
   `/srv/simplex/screenshots` and mount it read-only at `/mnt/screens`
   when creating the retained container. For SSH, provision the share on
   the worker host. The Hub does not mount or transfer files. Only expose
   the cache. Separate trust domains need separate mounts and Hub instances.
3. Verify access using the actual worker account. On POSIX the Hub creates
   private directories and files with modes `0700` and `0600`. Match the
   reader's effective identity, including container UID mapping. Check
   access to a nested private test file before continuing. A read-only
   mount still exposes other readable frames on the share.
4. Provide `MODEL_API_KEY` in the worker's environment. Local workers
   inherit the Hub environment. From the repository root on the desktop
   host, start the matching Hub with Node.js 22.18 or later.

```sh
npm ci --prefix hub --ignore-scripts
npm run build:release --prefix hub
node hub/dist/bin/simplex-hub.js
```

5. In **Configurations**, save a [launch profile](../reference/launch-profiles.md)
   with the executable selected above. Docker, SSH and custom launchers
   need this additional top-level mapping. Set it to the worker's view
   of the shared directory. Local Windows paths need a drive or UNC share.

```json
{ "computerUse": { "screenshotDirectory": "/mnt/screens" } }
```

## Save the worker YAML

In the Hub's **Configurations** editor, add `- schema_file: computer-use.yaml`
to `hub_remote_call.tools` after the builtins you want to keep. The Hub
inserts `computer_observe` and `computer_act` when it creates the session
snapshot. The declaration file ships with the Hub. The worker needs access
to the PNGs only. The Hub still checks the session and device permissions.

The seeded YAML already lists both toolsets. Its auxiliary selector and
remote-call block are commented out. The following **complete Hub worker
profile** keeps all five builtins. Replace the example
[provider profiles](../providers/index.md) as needed. The driver must
support tools and the auxiliary model must accept image inputs.

```yaml
providers:
  primary:
    plugin: deepseek
    model: deepseek-flash
    endpoint:
      auth: {scheme: bearer, api_key: "${MODEL_API_KEY}"}
  vision:
    plugin: deepseek
    model: deepseek-flash
    endpoint:
      auth: {scheme: bearer, api_key: "${MODEL_API_KEY}"}
driver_model: primary
modality_assist_model: vision

tools:
  intrinsic: [modality_assist, hub_remote_call]
client:
  endpoint: "{{hub.events_endpoint}}"
security:
  confirmation:
    endpoint: "{{hub.confirm_endpoint}}"
    timeout_ms: 120000
persistence:
  enabled: true
  backend: sqlite
  directory: "{{session.directory}}"

hub_remote_call:
  endpoint: "{{hub.tools_endpoint}}"
  timeout_ms: 120000
  tools:
    - builtin: plan
    - builtin: ask_user
    - builtin: subagent_fork
    - builtin: subagent_send
    - builtin: subagent_receive
    - schema_file: computer-use.yaml
```

## Grant observation in the panel

1. Choose **Validate** on both saved files. Open **Create a session**,
   enter an ID such as `desktop` and select the launch and worker profiles.
2. Under **Computer Use**, select **Allow desktop observation**. Leave
   **Mouse control** and **Keyboard input** unchecked. Changing profiles
   resets these choices. The panel checks declarations and path settings.
   Verify actual file access and vision support separately.
3. Choose **Create session**. Check for **View only** in the session header,
   then select **Start**. A tool declaration alone grants no desktop access.

![Create a session with desktop observation enabled and both input devices off](./assets/desktop-session.png)

For an existing session, stop the worker and wait for it to disconnect.
Wait for process cleanup or launch recovery to finish as well.
Open **More actions → Computer Use**, make the same selections and choose
**Save changes**. Start the worker again. Permission changes take effect
without a Hub restart and leave the worker configuration intact.

A managed allocation keeps its startup snapshot. If it lacks tools or a
path mapping, create a new session with the corrected profiles. See
[session lifecycle](../hub/configurations.md#session-lifecycle).

## Verify the first run

Keep the panel's confirmation mode on **Ask**. Send a short text-only
request such as “Reply ready without calling any tools.” Wait for the run
to finish. Save this check as `check-desktop.mjs` on a trusted machine and
run `node check-desktop.mjs desktop`. Set `HUB_URL` if the Hub uses another
origin and `HUB_PANEL_TOKEN` if authentication is enabled. The snapshot
contains private history. This check prints only tool availability.

```js
const base = process.env.HUB_URL || 'http://127.0.0.1:8800';
const session = process.argv[2] || 'desktop';
const token = process.env.HUB_PANEL_TOKEN;
const url = new URL('/api/sessions/' + encodeURIComponent(session) + '/snapshot', base);
const response = await fetch(url, {
  headers: token ? { Authorization: 'Bearer ' + token } : {},
  redirect: 'error'
});
if (!response.ok) throw new Error('Snapshot HTTP ' + response.status);
const { state } = await response.json();
if (!Array.isArray(state?.tools)) throw new Error('Complete a turn and check persistence');
const required = ['computer_observe', 'computer_act', 'modality_assist'];
for (const name of required) {
  const present = state.tools.some(tool => tool.name === name);
  console.log(name, present ? 'present' : 'missing');
  if (!present) process.exitCode = 1;
}
```

All three lines should report `present`, even while both input devices are
disabled. The snapshot reflects the worker's registered tools. If inspecting
a Chat Completions test endpoint, verify the same names under
`tools[].function.name` in the **driver** request. An auxiliary request has
no tools. A running process or a model's claim that it can see the screen
does not verify the catalogue.

1. **Observe.** Put a random test word in the window without typing it into
   the chat. Ask the driver to call `computer_observe({})`, then in the
   same run use `modality_assist` to read the word. Approve the observation.
   Expect a path, frame ID, dimensions and coordinate space, then a separate
   vision request and a text answer. File transmission to the auxiliary
   provider has no additional approval. Stop if the returned word is incorrect.
2. **Mouse.** Stop the worker and wait for disconnection. In **More actions
   → Computer Use**, enable **Mouse control**, save and start the worker.
   Ask the model to observe
   again and check that the image includes the bottom-right corner of the
   primary display. Locate a harmless target away from the top-left corner
   and move the pointer there using the [frame's coordinate space](#coordinates-and-detail).
   Check the proposed coordinates before approving. Stop if the pointer misses
   the target. Only then try one click in the test window and inspect the new frame.
3. **Keyboard.** Repeat the stop, edit and start steps with **Keyboard
   input**. Focus an empty test editor. Ask for a fresh
   observation and a short printable test string. Review the target and
   text before approving. Never type credentials. Focus can change between
   observation and dispatch.

To revoke access, cancel any active run, stop the worker and wait for it
to disconnect. In **More actions → Computer Use**, clear **Allow desktop
observation** and choose **Save changes**. This clears both devices too.
Already dispatched input cannot be undone. Grants survive a Hub restart
and end when the session is deleted. Headless subagents never inherit them.

The panel disables devices that the host prohibits. For example, this
Hub allows mouse control and prohibits keyboard input.

![Computer Use on a narrow screen with keyboard input disabled by the Hub](./assets/desktop-permissions.png)

## Coordinates and detail

The Hub scales each full view and crop proportionally before PNG encoding.
With the default `computerUse.screenshots.maxEdge` of 1280, a 3840 × 2160
display produces a 1280 × 720 image. Smaller captures retain their size.
The returned `width` and `height` are the actual PNG dimensions in pixels.

The current `computer-use.yaml` sets `coordinate_space` to `normalized`
for both tools. The worker fills this in before confirmation. Ask
`modality_assist` for integer coordinates from 0 to 1000 on **each** axis.
The top left is (0, 0), the center is (500, 500) and the bottom right is
(1000, 1000). Pass those values directly to `computer_act`. Scroll deltas
remain wheel steps.

For small targets, ask `computer_observe` to capture a region of the latest
frame. This example selects the bottom-right quarter of the desktop.

```json
{
  "frame_id": "<latest frame_id>",
  "region": { "left": 500, "top": 500, "width": 500, "height": 500 }
}
```

Both `left + width` and `top + height` must be at most 1000. The helper
captures that area again from the desktop, so a crop can reveal more detail.
Crop edges round outward to include every contributing source pixel. The
entire crop spans 0 to 1000 on each axis. Use its new `frame_id` and local
coordinates for the next action or crop. An action returns a full view.

Older session snapshots and inline tool declarations that omit
`coordinate_space` use `pixels` measured from the top left of the latest
PNG. Check the result before asking for target coordinates. The Hub
rejects a change of units on a referenced frame.

To switch to normalized coordinates, create a new session with the updated
bundled tool file. If you maintain inline declarations, update
`computer_observe` and `computer_act` together from the same version of
`computer-use.yaml`. When the tools have no coordinate space in common,
the panel allows observation and blocks mouse and keyboard grants.

## Frame lifetime and recovery

Only the latest frame can authorize one action or a new crop. Its 60-second
default input window starts at capture. Files remain available for
comparison within the run for up to 600 seconds, subject to the defaults
of 20 PNGs and 128 MiB total. Each PNG is at most 8 MiB. Run completion,
cancellation, disconnection and shutdown trigger cleanup. See
[Hub settings](../reference/hub-settings.md#computer-use) for overrides.

| Symptom | Recovery |
| --- | --- |
| Missing tools or `not_implemented` | Check the two builds, worker YAML and the launch executable. Verify the catalogue in a fresh managed session. |
| `backend_unavailable`, `unsupported_environment` or `desktop_unavailable` | Check the optional modules under the effective Hub data directory, the interactive login, OS permissions and primary display. On X11 verify that the Hub can run `xrandr`. |
| `computer_disabled` or `permission_denied` | Check **More actions → Computer Use** and the host device limits. If the controls are missing, check the Hub version and `computerUse.enabled`. Restart the Hub only after editing its startup file. |
| `desktop_busy` | Wait for the other operation or run to finish, or have its operator cancel it. |
| Missing path or `screenshot_directory_unavailable` | Check the launch snapshot, worker-side mount and file permissions. Inspect the PNG during the same run. |
| `stale_frame`, `frame_expired` or `click_dispatched: false` | Request a fresh observation. A layout change can stop a click after the pointer moved. Verify the new primary and target first. |
| `screenshot_cache_full` or `capture_too_large` | Close file readers and check available space and cache limits. The Hub charges busy files until a cleanup retry succeeds. |
| `delivery_unknown`, lost reply or missing follow-up image | Input may already have happened. Never automatically repeat it. Verify the application state with a fresh observation if access remains available. |
| `input_release_unknown` | Input release could not be confirmed. The Hub suspends desktop access across runs. An operator must check for held keys and buttons, restore a safe desktop and restart the Hub before using it again. |
