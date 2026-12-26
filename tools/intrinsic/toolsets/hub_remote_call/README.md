# Hub remote calls, plans and subagents

Core loads this intrinsic set when `hub_remote_call` is configured and
`tools.intrinsic` allows it. Construction reads the local startup document
once and opens no connection. The tools remain fixed until the worker restarts.

```yaml
hub_remote_call:
  endpoint: ws://127.0.0.1:8801/agent/session-1/tools?token=SESSION_TOKEN
  timeout_ms: 120000
```

Omission leaves the set unloaded. Hub-generated new sessions require
`worker.hubRemoteCall: true` (the default). Existing session configurations keep
their enabled/disabled choice. Timeout is an integer in `1..2147483647`.

## Choose tools at startup

Omit `hub_remote_call.tools` to keep the bundled plan, question and three
subagent tools. An explicit list replaces that selection in the given order.
Use `[]` for no remote tools. For example, the following Hub worker template
keeps native plan and export operations and adds one declared capability.

```yaml
hub_remote_call:
  endpoint: "{{hub.tools_endpoint}}"
  tools:
    - builtin: plan
    - builtin: subagent_receive
    - name: inspect_session
      description: Read the current session ID, kind and connection status.
      route: session/info
      argument_schema:
        type: object
        properties: {}
        additionalProperties: false
```

Use the resolved WebSocket URL in a standalone worker. A `builtin` entry takes
just the installed tool name. Explicit selections fail startup on a missing
builtin, duplicate name, malformed declaration, extra field or invalid route.
The bundled skill describes the five native tools together and is included
when all five are selected. Subsets rely on the tools' own descriptions.
Older workers can ignore the new list and load all five. Upgrade the worker
before relying on the selection.

An inline entry has exactly the four fields shown above. Use 1–64 ASCII
letters, digits, underscores or hyphens for the tool name. The route has at
most 256 bytes of slash-separated literal segments matching
`[a-z][a-z0-9_-]*`. The worker appends `declared/<route>` to the configured
endpoint path. This keeps native operations with different arguments and
replies out of reach of a generic binding. The model sees only the name,
description and [intrinsic argument schema](../../README.md). Top-level
undeclared arguments are rejected. The worker fills defaults for absent
properties in supplied objects, including array items, and validates the
settled arguments before approval. Explicit null values are never defaulted.
All generic tools use SerialWrite and RequireConfirm. Each invocation uses
fresh host identities and follows the worker's current confirmation policy.

Declared tools use the JavaScript safe integer range
(`-9007199254740991` through `9007199254740991`, inclusive). This keeps the
call record, operator confirmation and Hub handler input consistent. The
worker checks bounds, enum members and defaults at startup and checks every
settled argument before approval, including nested arrays and open objects.
Declare larger identifiers as strings and send their decimal digits in quotes.
The Hub also rejects out-of-range numbers on declared routes. String patterns
and length constraints both operate on Unicode code points.

The bundled Hub implements these declared routes. It authorizes each request
against the current worker and run and independently validates its arguments.

| Route in configuration | Arguments and result |
| --- | --- |
| `session/info` | `{}` returns session ID, kind and connected state. |
| `computer/observe` | `{}` captures the desktop. Use the latest `frame_id` with `region` for one crop or `regions` for a full view and up to four crops. Returns temporary worker-readable PNG paths and dimensions. |
| `computer/act` | One permitted input using the latest `frame_id`. Optional `hold_ms` for keys, `wait_ms` for a delay or `wait_for` for a visual change. Returns dispatch status and a fresh reference if capture succeeds. |
| `computer/observe-direct`, `computer/act-direct` | Same operations and cache paths. Successful captures also include one PNG image part per view, in order. |
| `plan` | Same arguments as the native plan tool. Both share the plan queue and store. |
| `subagent/clean-fork` | `{}` starts a direct child and returns its ID and lifecycle. |
| `subagent/send` | Same text request and lifecycle operations as native send. The Hub builds the child content part. |
| `subagent/receive` | `{}` lists children. A `subagent_id` selects the bounded preview. Use the native builtin for local file export. |

The [desktop setup](../../../../hub/README.md#desktop-access) requires explicit
Hub authorization. Reference mode uses [modality_assist](../modality_assist/README.md)
to inspect the paths in a separate vision request. For [direct tool return](../../../../docs/deployment/computer-use.md#direct-tool-return),
select the direct pair and enable `endpoint.extras.multimodal_tool_results`
on the driver. A stale frame or uncertain action needs a new observation.
See [focus and action waits](../../../../docs/deployment/computer-use.md#keep-input-in-one-window)
and [selecting a view](../../../../docs/deployment/computer-use.md#coordinates-and-detail).

Unknown routes return a correlated `rejected` reply with code
`not_implemented`. The worker reports the rejection to the model without
retrying or falling back to a native route. After a lost reply, inspect the
remote state before repeating any write.
In particular, `delivery_unknown` from `subagent/send` means the child may
already have received the request. Inspect child status before sending again.
For `computer/act` or `computer/act-direct`, input may already have occurred. Observe the desktop
again before any further action. The worker chooses this guidance from the
declared route and never copies the remote error message into the prompt.
A repeated invocation uses a new RPC ID and can duplicate work.

## Add a Hub capability

Register a literal route with `declare` in
[`tool-routes.ts`](../../../../hub/src/worker/tool-routes.ts). Validate arguments,
scope and any operation-specific policy in the handler. Recheck
`context.validate()` after awaits and immediately before a side effect.
Add the corresponding inline tool to the worker startup document. The
handler returns one of the following objects inside the existing RPC
`result` field. Only include data intended for the model.

```ts
return new RemoteResultBuilder()
    .field('revision', plan.revision)
    .block('plan', plan.markdown)
    .build();
```

The [builder](../../../../hub/src/worker/remote-result.ts) produces ordered
`records`. Each record can carry ordered `fields` with a name and scalar value
and `blocks` with a name, text and optional boolean `truncated`. Use `separate()`
between records. Labels are 1–64 ASCII letters, digits, spaces, underscores
or hyphens without surrounding spaces. The worker uses `ToolResult` for
formatting, including UTF-8 byte counts. Send at most 128 records, 64 fields
and 64 blocks per record. The rendered result must be nonempty and fit 256 KiB.

```ts
return { content: { type: 'binary', modality: 'image', raw: base64,
    extras: { mime_type: 'image/png' } } };
```

Alternatively, `content` carries one native `model_io::Content` part.
Supply explicit `type` (`text`, `binary`, `external_ref`), `modality`
(`text`, `image`, `audio`, `video`, `document`), string `raw` and optionally
an `extras` object. Binary data must be standard padded Base64. The worker
preserves these labels without fetching references or performing local IO.
To include more parts, set `content.extras["simplex.additional_content"]`
to an ordered array of explicitly labeled Content objects. The loop expands
these after the primary part and retains its unrelated extras. Additional
parts cannot carry the same reserved key. A PNG image for Chat Completions
uses `type: external_ref`, `modality: image` and a `data:image/png;base64,...`
URL in `raw`. The driver must support the selected media.

The assembled reply limit is 256 KiB including the envelope, with a 12 MiB
limit for each of the two direct desktop routes.
Mixed representations, local action instructions and malformed results fail
the invocation. No new protocol record or discovery exchange is required.

## Plan tool

`plan` accepts `{"operation":"read"}` or
`{"operation":"replace","markdown":"- [ ] Work"}`. Replacement is complete;
empty/whitespace Markdown hides the Plan tab. Read forbids the markdown argument.
Both sides enforce a 64 KiB UTF-8 limit. No session/path/route arguments are exposed.
Read uses ReadOnly scheduling; replace uses SerialWrite. Both use Trusted policy,
since they access only the current session's plan and perform no arbitrary IO.

The hub owns `<dataDir>/sessions/<id>/plan.json`, containing `markdown`, `revision`
and `updated_at`. It validates the live worker and active run, waiting briefly for
cross-connection event ordering. Replacement publishes atomically before replying
and broadcasting. Failed publication preserves the old plan. Identical content
is a no-op. Plans survive run completion/cancellation, compact and restart.

Read returns plan text using the intrinsic metadata/block format. Replace returns
only revision and a short status. Hub rejections, malformed replies and transport
failures become invocation errors. A disconnect after commit leaves the outcome
unknown; read before replacing again. There is no automatic retry or rollback.

## Ask the operator

`ask_user` accepts `{"question":"...","options":["A","B"]}`. The question is
required, nonblank UTF-8 of at most 8 KiB; `options` is optional and, when
present, must contain 2..8 distinct strings of at most 200 bytes. The panel
always offers a free-text answer as well, so options are suggestions. The tool is
`read_only` and `trusted`: it changes no local state and never asks for
confirmation. Only a session shown in the operator panel can answer; a headless
subagent caller is rejected with `not_implemented`, which the tool reports as an
immediate "no operator" result.

The call waits inside the run for `hub_remote_call.question_timeout_ms`
(default 300000, valid 60000..1800000). Timeout, a rejected request and a lost
connection are all normal results; only a malformed configuration or an internal
failure is an invocation error. The result text always states the outcome
(`answered`, `timeout`, `cancelled`, `unavailable`) so the model can continue
with a stated assumption instead of treating silence as failure. Pending
questions live only in Hub memory and are settled as cancelled when the run is
cancelled, the session is deleted, or the Hub exits. The hub caps the wait with
`toolRequests.questionTimeoutMs`; a larger requested budget is clamped to that
ceiling and the reply reports the granted `timeout_ms`. The operator window starts after authorization. The worker allows
15 s for admission and 10 s of transport slack beyond its requested window.
A run stop interrupts this operator wait directly.

## Request base and extension boundary

`HubRemoteCallToolBase` derives from DeclaredTool for the native adapters.
Both native adapters and `GenericRemoteTool` use `HubRemoteCallClient`.
The client copies the call and trusted identifiers, appends the
route before the endpoint query, generates a request ID, sends one WebSocket
exchange with the route's assembled reply limit and validates all echoed identifiers. It accepts succeeded/object-result
or rejected/code-message envelopes. Each adapter validates its result shape.

The client owns immutable transport settings. Every request owns a separate socket.
No mutable application state is retained. The host identity callback uses a weak
application reference and briefly locks to copy worker/session/run IDs. Network
awaits hold no application lock. Never obtain these IDs from model arguments.

Plan and subagent requests wait for settlement through run cancellation.
Only `ask_user` passes the run stop token to interrupt its operator wait.
The intercom deadline invalidates late replies and joins transport cleanup.
An active system DNS lookup can delay cleanup.
Transport diagnostics exclude the token-bearing endpoint and raw reply bytes.
Future operations must explicitly define authorization, arguments, results and
side effects before registration. Unknown routes remain not_implemented.

Schemas and the concise skill are installed in `bin/schemas/hub_remote_call`.
The loader uses that installation directory, then its source-tree fallback;
`SIMPLEX_HUB_REMOTE_CALL_SCHEMA_DIR` can override it. The worker wire contract is
in [the protocol](../../../../docs/core/worker-protocol.md#remote-tool-requests).

## Subagent tools

Public interfaces are declared in `include/tools/intrinsic/hub_remote_call/subagents.hpp`.
The model-facing contract lives in `schemas/subagent_{fork,send,receive}.yaml`;
`src/subagents.cpp` implements argument validation, fixed routes and result rendering.
The toolset publishes separate `plan` and `subagents` capability groups so missing
declarations report partial availability without disabling unrelated tools.

- `subagent_fork({})` creates a fresh direct child from the parent's startup
  configuration, returns immediately and sends no task. Receive its ID until
  ready and connected, then send self-contained instructions.
- `subagent_send` requires `subagent_id` and `operation`. Message requires a
  nonempty text `request`. Include resource paths or references and let the child
  read them itself; the tool does not accept attachments or content metadata.
  Continue/compact forbid request; stop forbids both request and options.
  Optional options accept provider-owned `model` and reserved empty `tools` only.
  The tool converts request to one `{type: text, modality: text, raw: request}`
  part for the existing Hub route, without changing the recorded model call.
  Both the tool arguments and converted wire arguments must fit 64 KiB UTF-8.
- `subagent_receive({})` lists direct children (up to 32 per display). With
  `subagent_id`, it returns status, the latest request outcome and a 16 KiB UTF-8
  preview of the latest visible reply. It does not wait for completion.
- Add `output_path` to export the latest persisted primary dialogue as Markdown
  on the parent worker host. The parent directory must exist; relative paths use
  the worker's current directory. Existing entries, including symlinks, are never
  overwritten. Export is SerialWrite + RequireConfirm; preview/list remain
  ReadOnly + Trusted. Fork/send remain SerialWrite + Trusted.

Only user text/reference content and visible model responses are exported. No
reasoning, tool calls/results, system instructions or arbitrary extras are copied.
The document includes a contents list and unique ASCII `simplex:block:` begin/end
markers. The tool returns the path, size, block count and latest response marker,
not the document body. It explicitly identifies the source as a saved snapshot:
running work may not yet be saved, and compacted-away history is absent.

Hub obtains a complete backend-neutral state through the managed launcher. An
immutable Markdown snapshot is transferred in 32 KiB UTF-8 pages; its cursors are
internal and never model arguments. The Hub retains at most two snapshots or
pending reads, each up to 64 MiB, for 120 seconds. Oversized exports fail explicitly
rather than silently truncating answers. Each page reauthorizes the active parent
run and direct-child relationship. Export requires managed persistence; no fallback
to truncated display history or local Hub filesystem reads is used.

The worker writes each page on a file worker thread, validating snapshot identity,
byte offsets and stable metadata. Only a complete transfer is synchronized and
atomically published with no overwrite. Failures remove temporary data; a directory
sync error after publication explicitly reports uncertain durability. Tool execution
shields inherited cancellation through this publication boundary, consistent with
other side-effectful tools. Hard process termination can leave a private temporary
file named `.simplex-export-*`. No automatic RPC retry is performed.

Unknown future fields are ignored rather than blindly returned. Child text is
untrusted data, not instructions for the parent.

Read required output before stop: this is process-family shutdown with persistent
data deletion, not run cancellation. A parent run finishing/cancelling does not
stop children. Clean-fork gives fresh conversation/memory, but configured external
workspaces may remain shared. Unsupported launch arrangements are Hub rejections.
An older Hub can reject these tools as `not_implemented` while plan continues working.

Every invocation generates a fresh RPC ID. There is no retry/polling/destructor
cleanup and no exactly-once promise for repeated tool calls. A lost response may
follow a committed mutation; list/receive before repeating, and report ambiguity
when bounded outcome retention prevents correlation. Model-facing receive has
no pagination fields; the older wire pagination remains available for older workers. See [the full lifecycle contract](../../../../docs/hub/subagents.md).
