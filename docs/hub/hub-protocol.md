# Hub panel wire reference

**Panel protocol** `simplex-hub-panel`, version **1**. Use this appendix to look up
a wire message, capability or error when implementing a panel in any language.
For connection setup and a typed observer, see the [Hub UI SDK](ui-sdk.md).

## JSON API

Read public metadata from `GET /api/meta`. Use operator authentication for
protected endpoints when a panel token is configured. Check both HTTP status
and the response body for supervisor outcomes.

| Surface | Operations |
| --- | --- |
| Sessions and processes | List, create, inspect or delete sessions under `/api/sessions`. Force kill is bound to one supervised launch. |
| Display and inspection | Read event/log tails and a saved snapshot by session. Use `POST /api/sessions/:id/answer` for exact answer pages. |
| Configuration | Read templates and validate, save or preview reusable launch and worker files under `/api/configurations`. |
| Desktop access | [Inspect or change grants](#desktop-access) for ordinary sessions with the authenticated panel API. |
| Delegation | Inspect recovery and update headless approval policy. See [Headless subagents](subagents.md). |
| Skills and decoration | Read the skill library or fetch configured background image bytes. |

Session descriptions expose the effective `spec.autoCompactThreshold` and
`spec.maxAutoCompactions` for the worker's automatic compaction policy. Full
method/path pairs and status-specific request and reply types are available in
[the REST contract](https://github.com/Hazer-BJTU/simplex-cpp/blob/main/hub/ui/rest.ts).

For legacy local storage, `GET /api/sessions/:id/snapshot` skips a `state.json`
larger than 8 MiB. The response has `state: null` and a `state_error` explaining
the limit. The Hub can still return a smaller `readable.md` in `readable`.

Capture `session.lifecycle_id` from the displayed session when opening a
force-kill confirmation. Send `{"lifecycle_id":"<captured ID>"}` to
`POST /api/sessions/:id/force-kill`. A missing or malformed ID returns 400.
A superseded launch returns 409 (`stale_lifecycle`). Dismiss the old
confirmation and ask again for the current launch.
An exited parent with `child_job_cleanup_pending: true` can force-kill its
verified headless Windows jobs using the same launch ID, even when its own
`process` is null. If those jobs are cleared but the Hub cannot confirm the
parent's termination, REST returns HTTP 200 with `ok: false`,
`how: "termination-unconfirmed"` and an explanatory `error`. The WebSocket
action returns `worker_action_failed` with the same result. In either reply,
`forced: true` can refer to a descendant. A `process` WebSocket update also
carries the launch ID for the process it displays.

### Desktop access

Read `GET /api/configurations` before offering grants. An optional
`computerUse` object reports `authorization` (`allowlist` or `session`)
and the host's `mouse` and `keyboard` limits. Only `session` mode accepts
grants. Session descriptions carry `computer_use.policy`, effective
`computer_use.access` and, in session mode, an opaque `computer_use.revision`.
Disabled Hubs, older versions and headless sessions omit this status.

- Send a launch and worker selection or `{"session":"desk"}` to
  `POST /api/configurations/computer-use` to check the library pair or
  saved session snapshot. Once bound, the allocation record supplies
  the worker configuration and target. When the observation tool is available,
  `deliveryMode` is `reference` for a PNG path or `direct` for a screenshot
  sent to the main model with the path. Optional `observationBlocked`, `inputBlocked`
  and `warning` strings describe missing requirements. Checks inspect
  configuration only. The Hub repeats them when granting access.
- `POST /api/sessions` and WebSocket `create_session` accept a top-level
  `"computerUse":{"observe":true,"mouse":false,"keyboard":false}` alongside
  `spec`. Select both configurations to grant access. Omission leaves a
  new session ungranted in session mode. Input requires observation.
- To replace the grant, stop and disconnect the worker. Send the current
  `revision` and the complete `computerUse` object to
  `PUT /api/sessions/:id/computer-use`. Send all three flags as `false` to
  revoke. The response contains the updated `session`. A busy session,
  pending process cleanup, unconfirmed managed launch or stale revision
  returns 409. Wait for cleanup or recovery, then refresh before retrying.

The grant belongs to this ordinary session. It survives a Hub restart,
requires no worker configuration change and ends with the session.
See [Computer use](../deployment/computer-use.md) for the setup and checks.

## Panel WebSocket

Connect to `/panel/ws` and exchange JSON text messages with `v: 1` and
a `type` discriminator. The Hub announces its protocol and capabilities in
`welcome.hub`. For paged replay, scope the cursor to the session and
`transcript_epoch`. Confirmations reach every connected panel client.

### Client to hub

| Message | Key fields | Effect |
| --- | --- | --- |
| `subscribe` | `session`, optional `since`, `paged`, `replace`, `request_id` | sends `subscribed` with the transcript after `since`; `paged: true` opts into paced replay when `transcript-pages` is advertised |
| `unsubscribe` | `session` | stops live messages for that session |
| `list_sessions` | — | answers with `sessions` |
| `create_session` | `session`, optional `spec` and `computerUse` | answers with `created`, or `session_exists` / `invalid_session` |
| `delete_session` | `session` | requests session removal and emits `session_removed` on success |
| `worker` | `session`, `action`: `start`\|`stop`\|`restart`\|`force-kill`. Force kill requires the captured `lifecycle_id`. Start and restart accept `spec`. | answers with `accepted` (carrying the result) or `worker_action_failed` |
| `input` | `session`, `operation?`: `message` \| `continue` \| `compact`, optional `content`, `request_id`, `options` | Omitted `operation` means `message`. `message` requires content; `continue` and `compact` omit it. Validates, sends a payload, answers with `accepted` and `request_id` |
| `history` | `session`, optional `request_id`, `start`, `step`, `limit`, `user_cursor` | Requires `session-history`. The transient reply uses the [worker history cursors](../core/worker-protocol.md#read-a-display-history-page) for turns, steps and long steering inputs. |
| `signal` | `session`, `operation`: `status`\|`options`\|`cancel`\|`shutdown`\|`steer`. For `steer`, send the current `run_id`, a new `request_id` and message `content`. | `accepted` confirms forwarding. Check the worker's `steer` event for the outcome. A refusal returns `signal_not_sent`. |
| `confirmation` | `session`, `confirmation_id`, `decision`, optional `reason`, `request_id` | answers with `accepted` or `confirmation_rejected` |
| `question_answer` | `session`, `question_id`, `answer` with exactly one of `text` or `option_index` | answers with `accepted` or `unknown_question` / `invalid_answer`; removes the pending question |
| `logs` | `session`, optional `limit` | answers with a bounded tail of captured worker lines |
| `status_snapshot` | `session`, optional `since` | answers with a fresh `snapshot` |
| `ping` | — | answers with `pong` |
| `subagent_policy` | `session`, `policy`: `ask`\|`deny`\|`approve` | updates only new headless confirmation requests; existing prompts remain actionable |

### Hub to client

| Message | Key fields | Meaning |
| --- | --- | --- |
| `welcome` | `hub`, `sessions`, `subscriptions` | sent once per connection |
| `sessions` | `sessions` | full list, on request |
| `session` | `session` | one session changed |
| `session_removed` | `session` | removed from the panel session list |
| `subscribed` | `session`, `transcript`, `logs`, `latest`, `transcript_epoch`, optional `plan`, `questions`, `replay_more`, `replay_reset`, `request_id` | subscription replay page |
| `created` | `session` | session created by this client |
| `event` | `session`, `hub_seq`, `envelope` | one bounded worker display event |
| `confirmation` | `session`, `open`, `confirmation`, optional `outcome` when closing | prompt opened or retired/answered; broadcast to connected panels |
| `process` | `session`, `process` | worker process state changed |
| `connection` | `session`, `connected`, `identity` | event connection opened or closed |
| `request` | `session`, `request` | payload outcome changed |
| `logs` | `session`, `lines`, `dropped` | log tail, only in response to `logs` |
| `snapshot` | `session`, `transcript` | transcript plus description, on request |
| `accepted` | `action`, `session`, plus action-specific fields | the command was accepted |
| `error` | `error`, `message`, optional `request` | the command was refused |
| `plan` | `session`, `plan` | latest persisted session plan; an empty markdown string clears it |
| `questions` | `session`, `questions` | complete pending-question set after any change; an empty array removes the cards |
| `pong` | `at` | heartbeat reply |

### Error codes

| Code | Meaning |
| --- | --- |
| `bad_json` | the message was not JSON |
| `bad_message` | the message was not a JSON object |
| `unsupported_version` | `v` is not 1 |
| `unknown_session` | no such session |
| `invalid_session` | the session id is not 1–128 `[A-Za-z0-9_-]` |
| `session_exists` | the id is taken |
| `session_busy` | a worker is running or connected; stop it first |
| `headless_restricted` | direct panel conversation/control is unavailable for headless workers |
| `invalid_policy` | safety policy operation requires a headless session |
| `input_not_sent` | validation failed or the worker is not connected |
| `signal_not_sent` | same, for signals |
| `unknown_confirmation` | that prompt is no longer open |
| `confirmation_rejected` | the decision was refused (already answered, or identity unverified) |
| `unknown_question` | that question is no longer open |
| `invalid_answer` | the answer was malformed or did not fit the question |
| `worker_action_failed` | worker supervision failed; inspect the diagnostic |
| `binary_not_supported` | panel messages must be text |
| `internal_error` | the hub failed to process the message; it is still serving |

### Capabilities

| Capability | Meaning |
| --- | --- |
| `worker-events` | worker envelopes are forwarded, unknown event names included |
| `confirmations` | tool confirmations are surfaced and can be answered |
| `operator-questions` | pending `ask_user` questions are shown inline and can be answered |
| `supervisor` | worker processes can be started, stopped, and force-killed |
| `transcript-replay` | `subscribed` replays the transcript after a cursor |
| `transcript-pages` | opt-in subscription replay uses paced, byte-bounded pages |
| `snapshot-view` | the worker's persisted snapshot can be read, never written |
| `transcript-epoch` | `transcript_epoch` is reported, so a stale cursor is detectable |
| `global-confirmations` | confirmations reach every client, not only subscribers |
| `answer-pages` | read exact worker answer content through authenticated bounded pages |
| `session-history` | panel can query a worker's simplified conversation history |
| `context-compact` | panel can request worker context compaction and display the result |
| `steer` | send a follow-up to an active task when its worker also advertises `steer` |
| `headless-subagents` | authenticated parent delegation and headless operator safety controls |

## Predefined skill library

These read-only HTTP routes share panel authentication. They do not change the
worker protocol or the panel `input` WebSocket message. Client implementations
expand selected instruction text into ordinary message content before sending.
The SDK exports `SkillSummary`, `SkillDocument`, `SkillList`, and `SkillTemplate`.

| Route | Successful response |
| --- | --- |
| `GET /api/skills` | `{ skills: SkillSummary[], errors: [{ id, message }] }` |
| `GET /api/skills/template` | `{ text: string }` containing authoring YAML |
| `GET /api/skills/:id` | `{ id, name, title, description, keywords, revision, text }` |

Summaries contain the document fields except `text`. `revision` is an opaque
content hash; clients retain the selected snapshot until an explicit refresh.
IDs are filename stems, never paths. `template` is reserved. Missing files return
404; invalid IDs or documents return 400. A malformed individual file is listed
under `errors`; exceeding the 256-file library limit fails the list request.
The limit is 64 KiB per source file. Store UTF-8 YAML files under
`<dataDir>/skills/` with `name`, `title`, `description`, `text`, and optional
`keywords`. The panel expands `@{skill:ID}` in place when sending a message,
up to 16 references and 256 KiB of expanded text. For an editable example, see
[the code review skill](https://github.com/Hazer-BJTU/simplex-cpp/blob/main/hub/schemas/skills/code-review.yaml).

## Optional panel decoration

Set `panel.background` in `hub.config.jsonc` and restart the Hub to load a
local PNG or JPEG. Clients receive a URL and revision in `HubMetadata.background`
and can request the image over authenticated HTTP. [Configuration example](https://github.com/Hazer-BJTU/simplex-cpp/blob/main/hub/hub.config.example.jsonc)
