# Computer use

Give a session a view of the Hub computer's primary screen. Start with
**View only**. You can enable the mouse and keyboard separately later.

Choose how the agent reads screenshots. If you're unsure what your model
supports, start with reference mode.

| Mode | How the agent reads the screen |
| --- | --- |
| [Reference](#reference-mode) (default) | The agent passes the PNG path to `modality_assist`. A vision model describes the screen in text. |
| [Direct tool return](#direct-tool-return) | The main model gets the screenshot and its path together. Choose this if it accepts images in tool results. |

Already have desktop access working? [Switch to direct tool return](#direct-tool-return)
by changing two settings in the worker YAML. Keep the same Hub settings
and screenshot folder.

## Check both installations

[Install the Hub and worker](../getting-started/installation.md#install-the-hub-and-worker)
or [build them together](../building/local.md). For direct return, use
builds that include `computer-use-direct.yaml` and a worker with direct
image support. The v1.5.1 worker supports reference mode only.
For new profiles using the bundled multi-region schemas, upgrade both
components together. Workers through v1.5.2 cannot load the `maxItems`
field in those schemas.

<details>
<summary>Using an older release?</summary>

- Workers before v1.5.0 can start without registering desktop tools.
- Hub v1.5.0 needs a [session ID allowlist](../reference/hub-settings.md#computer-use)
  and both tool declarations copied inline. Upgrade the Hub before using
  a scaled Windows display to avoid partial screenshots and misplaced clicks.
- If the Hub's `computer-use.yaml` lacks `coordinate_space`, omit `maxEdge`
  and use the returned image's pixel coordinates.

</details>

## Prepare the desktop host

Run the Hub on an isolated desktop. Close sensitive windows and use a
trusted panel. Screenshots can go to your model provider, and the agent
can interact with whatever window has focus.

- **Windows** — Run the Hub while signed in. Keep your usual display scaling.
  Use private, inheritable permissions for the Hub data and screenshot folders.
  Test in a regular window. Elevated or secure windows may block input.
- **macOS** — Give the app running the Hub Screen Recording permission.
  Grant Accessibility for mouse or keyboard control. Restart the app if prompted.
- **Linux** — Use X11 with `DISPLAY`, XTest and `xrandr`. On Ubuntu install
  `libx11-6`, `libxtst6` and `x11-xserver-utils`. If several monitors are
  active, select a primary one. Wayland, panning and transformed outputs
  are unsupported.

Install the desktop modules with the same Node.js installation as the Hub.
For a custom data directory, replace the prefix with `<dataDir>/computer-use`.
Use `npm.cmd` in PowerShell if needed.

```sh
npm install --prefix "$HOME/.simplex/hub/computer-use" --ignore-scripts --no-save robotjs@0.9.1 pngjs@7.0.0
```

To **bind a window on Windows**, append `koffi@3.2.1` to the same
install command. No extra module is needed for ordinary input or waits.

## Prepare storage and profiles before creating a session

Merge this block into `hub.config.jsonc` and remove any old `allowedSessions`
list. Restart the Hub. Anyone with panel access can grant the devices you
allow here. Set either device to `false` to disable it for all sessions.
New sessions start with no desktop access.

```json
{
  "computerUse": {
    "enabled": true,
    "authorization": "session",
    "permissions": { "mouse": true, "keyboard": true }
  }
}
```

In **Configurations**, save a [launch profile](../reference/launch-profiles.md).
Set `management.executable` to the installed `bin/simplex` or `bin/simplex.exe`.
Make `MODEL_API_KEY` available to the worker. Local workers inherit the
Hub's environment.

**Local worker.** Both modes use `<dataDir>/cache/screenshots` by default.
The worker needs read access to this private folder.

<details>
<summary>Docker, SSH or a custom launcher</summary>

Share only the dedicated screenshot folder. For example, mount it read-only
at `/mnt/screens` on the worker, then add this to the launch profile.

```json
{ "computerUse": { "screenshotDirectory": "/mnt/screens" } }
```

Check that the worker account can read files in nested folders. On POSIX
the Hub uses `0700` for directories and `0600` for files. Match the worker's
user ID, including container mappings. Keep separate caches for workers
that cannot share private data. See [screenshot directory setup](../reference/launch-profiles.md#screenshot-directory-for-computer-use).

</details>

<details>
<summary>Starting the Hub from source</summary>

Run these commands from the repository root with Node.js 22.18 or later.

```sh
npm ci --prefix hub --ignore-scripts
npm run build:release --prefix hub
node hub/dist/bin/simplex-hub.js
```

</details>

## Save the worker YAML

In **Configurations**, choose one of the worker profiles below. Both add
`computer_observe` and `computer_act`. Use your own [provider settings](../providers/index.md)
and keep any other tools you need.

### Reference mode

Add `- schema_file: computer-use.yaml` under `hub_remote_call.tools`.
Enable `hub_remote_call` and `modality_assist` under `tools.intrinsic`.
Set `modality_assist_model` to the name of a provider that can read images.

<details>
<summary>Copy a complete reference mode profile</summary>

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

</details>

## Direct tool return

The main model sees the screenshot immediately. It needs an endpoint
that accepts images in **tool results** (`role: tool`). Some endpoints
accept images only in user messages.

To switch from reference mode, edit the worker YAML in **Configurations**.

1. Find the provider named by `driver_model`. Under its `endpoint.extras`,
   set `multimodal_tool_results: true`.
2. In `hub_remote_call.tools`, change the desktop entry to
   `- schema_file: computer-use-direct.yaml`.

Save the profile and **create a new session**. Existing sessions keep
their original settings. You can omit `modality_assist` and
`modality_assist_model` if no other task needs them.

<details>
<summary>Copy a complete direct return profile</summary>

```yaml
providers:
  primary:
    plugin: deepseek
    model: deepseek-flash
    endpoint:
      auth: {scheme: bearer, api_key: "${MODEL_API_KEY}"}
      extras: {multimodal_tool_results: true}
driver_model: primary
tools:
  intrinsic: [hub_remote_call]
client:
  endpoint: "{{hub.events_endpoint}}"
security:
  confirmation:
    endpoint: "{{hub.confirm_endpoint}}"
persistence:
  enabled: true
  backend: sqlite
  directory: "{{session.directory}}"
hub_remote_call:
  endpoint: "{{hub.tools_endpoint}}"
  tools:
    - schema_file: computer-use-direct.yaml
```

</details>

**What gets saved?** Both modes cache a temporary PNG. In direct mode the
worker also saves screenshots in conversation history and may send them
again on later turns. Deleting the cached file leaves that history intact.

To trim older screenshots, add this optional setting to the worker profile.

```yaml
worker:
  multimodal_trimming:
    max_bytes: 16777216
    min_keep_messages: 1
```

Once tool images exceed 16 MiB in this example, the worker keeps all images
from the latest tool result that contains images. It replaces older images
with text in the saved conversation. [How image trimming works](../reference/worker-settings.md#multimodal-trimming)

Enable trimming before the first launch of a [managed session](../hub/configurations.md#session-lifecycle).
Once the session is bound, restarting it reuses its original configuration.
Create a new session to use the updated profile.

## Grant observation in the panel

1. In **Configurations**, validate the launch and worker profiles.
2. Open **Create a session**, enter a name such as `desktop` and select both
   profiles. Changing a profile resets your permission choices.
3. Under **Computer Use**, select only **Allow desktop observation**.
   Choose **Create session**, check for **View only**, then select **Start**.

![Create a session with desktop observation enabled and both input devices off](./assets/desktop-session.png)

## Verify the first run

Keep confirmation on **Ask**. Type a random word in an empty text editor
on the Hub computer. Leave it visible and send the agent this request.

> Look at my screen and tell me the word in the editor. Do not click or type.

Approve the screenshot only if the screen is safe to share. The model
provider can receive it without another prompt. Check the answer before
enabling any input. If the word is wrong, keep the session in view-only
mode and [check the setup](#frame-lifetime-and-recovery).

<details>
<summary>Optional check for missing tools</summary>

After one completed turn, save the script below as `check-desktop.mjs`.
Run it on a trusted machine because it reads a private session snapshot.
Replace `desktop` with your session ID. Set `HUB_URL` and `HUB_PANEL_TOKEN`
if your Hub uses a different address or requires authentication.

- Reference mode — `node check-desktop.mjs desktop`
- Direct return — `node check-desktop.mjs desktop direct`

Every listed tool should report `present`, even in view-only mode. For direct
return, keep the worker connected so the script can check image support.
If a local `state.json` exceeds 8 MiB, the Hub skips the preview. The file
is still saved, but this check cannot list its tools.

```js
const base = process.env.HUB_URL || 'http://127.0.0.1:8800';
const session = process.argv[2] || 'desktop';
const token = process.env.HUB_PANEL_TOKEN;
async function get(suffix) {
  const url = new URL('/api/sessions/' + encodeURIComponent(session) + suffix, base);
  const response = await fetch(url, {
    headers: token ? { Authorization: 'Bearer ' + token } : {},
    redirect: 'error'
  });
  if (!response.ok) throw new Error('Hub HTTP ' + response.status);
  return response.json();
}
const { state, state_error } = await get('/snapshot');
if (state_error) throw new Error(state_error);
if (!Array.isArray(state?.tools)) throw new Error('Complete a turn and check persistence');
const required = ['computer_observe', 'computer_act'];
if (process.argv[3] === 'direct') {
  const { session: current } = await get('');
  if (!current.connected) throw new Error('Connect the worker and try again');
  if (!current.worker_capabilities?.includes('direct-tool-images')) {
    throw new Error('Upgrade the worker for direct screenshots or use reference mode');
  }
} else required.push('modality_assist');
for (const name of required) {
  const present = state.tools.some(tool => tool.name === name);
  console.log(name, present ? 'present' : 'missing');
  if (!present) process.exitCode = 1;
}
```

</details>

## Enable or revoke input

Stop the worker and wait for it to disconnect. Open **More actions → Computer Use**,
change permissions, choose **Save changes** and restart the worker.

- **Mouse control** — Ask the agent to move the pointer to a harmless target
  near the bottom right of a test window. Check where it lands before allowing a click.
- **Keyboard input** — Focus an empty editor and ask the agent to type a short
  test word. Check the target and text before approving. Never enter credentials.
- **Revoke access** — Cancel any active run, then clear **Allow desktop
  observation**. This stops new screenshots and desktop input. In direct
  mode, any screenshots still in the conversation may be sent to the main
  model in later requests.

Grants survive Hub restarts. Deleting a session removes its grants.
Headless subagents never inherit them. A disabled device is unavailable
under the Hub's [device settings](../reference/hub-settings.md#computer-use).

![Computer Use on a narrow screen with keyboard input disabled by the Hub](./assets/desktop-permissions.png)

## Keep input in one window

On Windows, `computer_observe({"bind_window":true})` binds the foreground
window **when the approved observation runs**. Clicking **Approve** on
the target desktop can bring the panel to the front and bind it instead.

1. Keep **Ask** enabled. Where possible, approve from a trusted second
   device while the intended application has focus on the Hub desktop.
2. Start with observation only. Check the returned screenshot for the
   intended window and its active control, such as a focused text field.
   `window_bound: true` only confirms that a window was bound.
3. If you cannot verify the target, decline input. Clear a mistaken
   binding with a full observation using `bind_window: false`, then bind
   again. If the approval panel keeps taking focus, stay in view-only mode.

The Hub checks the foreground window before input and the pointer target
before each click. If focus changes, restore it and observe again.
If a double-click stops after the first click, `clicks_dispatched: 1`
means that click already went out. Check its effect before any further
input. The Hub never switches focus for you. The binding ends with the run.

This optional check still captures the primary display. Focus can change
while an input is in progress. Keep using an isolated desktop. If binding
is unavailable, a request to bind fails without sending input.

## Wait for the result of an action

By default, `computer_act` waits 150 ms after input and returns one image.
Use `wait_ms` (0–5000) for a different delay. For a slow update, add
`wait_for` to wait for a visible change to settle. For example, watch
the bottom quarter for up to three seconds after a short Space press.

```json
{
  "frame_id": "<latest frame_id>",
  "action": "key", "key": "space", "hold_ms": 60,
  "wait_for": {
    "region": { "left": 0, "top": 750, "width": 1000, "height": 250 },
    "timeout_ms": 3000, "stable_ms": 200
  }
}
```

- `hold_ms` (1–500) applies only to a key. RobotJS also pauses for this
  long after releasing it. Omit it to use the normal tap.
- `wait_for: {}` watches the latest view for up to 2500 ms, including
  the initial delay. Leave room for `stable_ms` (default 200) in the timeout.
  Choose a smaller region to avoid background animation.
- Local samples stay on the Hub. The final full screenshot reports
  `wait_status` as `stable`, `unchanged` or `timeout` (change without
  confirmed stability). Always check the result before acting again.
  A timeout never causes a second input.

## Coordinates and detail

If text is too small, ask the agent to take a closer look at that part of
the screen. The Hub takes a fresh screenshot of the area. By default, it
keeps the original proportions and limits the longer side to 1280 pixels.
For example, a 3840 × 2160 screen produces a 1280 × 720 PNG.

When reviewing a move or click, read the coordinates relative to the
latest screenshot, including a crop. Each axis runs from 0 to 1000.

| Top left | Center | Bottom right |
| --- | --- | --- |
| `(0, 0)` | `(500, 500)` | `(1000, 1000)` |

<details>
<summary>How to request one or more crops</summary>

This `computer_observe` call selects the bottom-right quarter of the
latest screenshot.

```json
{
  "frame_id": "<latest frame_id>",
  "region": { "left": 500, "top": 500, "width": 500, "height": 500 }
}
```

Keep `left + width` and `top + height` within 1000. Use the new
`frame_id` for the next crop or action. A crop replaces the previous
frame, so the next coordinates refer to the crop. Actions return a full
view. To scroll, send `dx` or `dy` in wheel steps at the current pointer.
Omit `x` and `y`. To reposition, move first and use the returned frame.

For details in several places, use `regions` instead of `region`. This
captures the screen once and returns the full view followed by up to four
crops in request order. For example, inspect the top and bottom strips.

```json
{
  "frame_id": "<latest frame_id>",
  "regions": [
    { "left": 0, "top": 0, "width": 1000, "height": 150 },
    { "left": 0, "top": 800, "width": 1000, "height": 200 }
  ]
}
```

Use the **new** `frame_id` and `view_id: 2` to act within the bottom
strip. Its center is still `(500, 500)`. Omit `view_id` for the full
screen. The same selection works for the next crop or wait region.
All views share one frame. The next capture replaces them together.

Direct mode attaches all images. In reference mode, pass the desired
paths (`path`, `view_1_path`, `view_2_path`) to `modality_assist` in one
array. Keep enough cache space for all images including the full view.
They share the 8 MiB PNG budget. For maximum detail in one area, use
`region` alone.

Older sessions with `coordinate_space` set to `pixels` use the PNG's own
pixels. If you maintain inline declarations, update both desktop tools
together from the same schema file. Create a new session to use the change.

</details>

## Frame lifetime and recovery

Only the latest screenshot can authorize one action or crop. By default,
it expires after 60 seconds. Temporary PNGs last up to 10 minutes during
the run. The Hub clears them when the run ends or the worker disconnects.
See [Hub settings](../reference/hub-settings.md#computer-use) for cache limits.

**If a click or keystroke may have gone through, check the screen before
trying again.** For `input_release_unknown`, check for held keys or buttons
and restore a safe desktop before restarting the Hub.

<details>
<summary>The agent cannot see the screen</summary>

- **Missing tools** — [Check both installations](#check-both-installations)
  and create a new session with the updated profiles.
- **Permission denied** — Check `computerUse.enabled` and
  **More actions → Computer Use**.
- **Desktop unavailable** — Check the [desktop modules and OS permissions](#prepare-the-desktop-host).
  If the desktop is busy, wait for the other run to finish.
- **Missing PNG** — Check the shared folder and the worker's read access
  while the run is active. If the cache is full, close programs holding
  screenshots open.

</details>

<details>
<summary>Direct return fails or the provider rejects the screenshot</summary>

Check that `multimodal_tool_results: true` is set on the provider named by
`driver_model`. If the endpoint accepts images only in user messages,
create a new session with the [reference profile](#reference-mode).

</details>

<details>
<summary>The agent can see the screen but cannot click or type</summary>

Check [device permissions](#enable-or-revoke-input) and use the same
desktop schema file for both tools. If the screenshot expired or the
display changed, ask the agent to look again and confirm the target.

</details>
