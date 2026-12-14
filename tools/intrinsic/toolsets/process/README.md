# Process tools

This intrinsic toolset connects `ToolRegistry` to a session-level
`ProcessSessionStore`. A store owns multiple child lifetimes, stable session IDs
and output cursors. `ProcessHandle` owns each child lifecycle; `process_io` owns
transport, queues, capture and I/O tasks. Native process and PTY mechanisms live
in `utils/subprocess`.

## Tools and approval

| Tool | Purpose | Scheduling / security |
| --- | --- | --- |
| `spawn_process` | Executable and literal argv; explicit environment and auto-release options | SerialWrite / RequireConfirm |
| `run_command` | Shell command in the selected PowerShell on Windows, or bash/sh on Linux | SerialWrite / RequireConfirm by default |
| `send_process` | Queue input, request input-end and/or signal a direct child | SerialWrite / RequireConfirm |
| `read_process` | Immediate generic output, optionally full or releasing an exited session | ReadOnly / Trusted |
| `poll_process` | Bounded wait for any selected session, report all selected sessions | ReadOnly / Trusted |

Names, argument schemas and descriptions are loaded from `schemas/*.yaml`;
`schemas/skill.yaml` supplies the injected model guidance. Defaults, including
`tty: false`, are settled before approval and execution. Declared type/security
fields document default C++ attributes; changing those fields does not override
them. Only the explicitly supported `config.bypass` policy changes `run_command`
classification.
A rejected launch creates no child or terminal. Respect approval denials.

## Windows shell selection

The host selects a shell once when constructing `run_command`. In
`schemas/run_command.yaml`, the packaged `config.windows_shell.mode` is
`auto`. It chooses the highest stable x64 PowerShell 7.x version from 7.3
onward, falling back to system Windows PowerShell 5.1 if none qualifies.
Use `powershell` to force 5.1, or `pwsh` to require 7.x. Older custom
declarations without `config.windows_shell` retain 5.1.

Discovery checks the machine's `Program Files\PowerShell\7\pwsh.exe`
and, outside a Windows Job, the worker account's stable Microsoft PowerShell
MSIX registration. A packaged shell and its descendants can outlive the
Hub's job. Workers in a Job therefore exclude MSIX, even for explicit paths.
Use the standard MSI or a portable ZIP installation for these workers.
The machine install wins ties. A WindowsApps `pwsh.exe` on PATH can be an
app execution alias. The worker uses the actual package directory, which
can change on upgrade. Restart the worker to select the new path.

Only `mode: pwsh` accepts `executable`, an absolute path to a real
`pwsh.exe` in a trusted installation. This bypasses discovery for portable
or nonstandard locations. Invalid settings or a missing required engine
prevent registration of `run_command` and produce a startup diagnostic.
Launch and script failures never trigger a retry under another engine.
On launch failure the worker logs the full diagnostic locally. The model
receives the failure stage, available OS error details and any invalid
working directory it supplied. The worker keeps the interpreter path private.
For `spawn_process`, the caller supplies the executable and sees it in diagnostics.
The model sees the version in the description and cannot select the engine.
See the [configuration example](../../../../docs/reference/worker-settings.md#choose-powershell-for-windows-commands).

Windows always requests confirmation for each PowerShell script.
Windows scripts inherit the host environment and can set variables with
`$env:NAME = 'value'`.
PowerShell reads stdin as UTF-8 lines and writes UTF-8 output and error
records. A command that has finished can return while stdin is open.
On normal completion, the final PowerShell command determines the exit status,
with 0 for success and 1 for failure. To return a native program's exact exit
code, use `exit $LASTEXITCODE` immediately after running it.
For example,
`[Console]::Write([char]0x732B)` returns `猫`. Programs launched directly
through `spawn_process` retain their original pipe bytes.

## Startup command bypass policy

These rules apply to the Linux shell.
Edit `config.bypass` in `schemas/run_command.yaml` (installed at
`<prefix>/bin/schemas/process/run_command.yaml`) and restart the worker. This
configuration is not exposed to the model, merged from tool arguments, or hot
reloaded. A custom `SIMPLEX_PROCESS_SCHEMA_DIR` selects the entire process schema
directory; copy the other declarations and skill there as well.

| `mode` | Readonly rule matches | Only trusted rule matches | Neither matches |
| --- | --- | --- | --- |
| `strict` (default) | RequireConfirm | RequireConfirm | RequireConfirm |
| `readonly` | ReadOnly + Trusted | RequireConfirm | RequireConfirm |
| `permissive` | ReadOnly + Trusted | SerialWrite + Trusted | RequireConfirm |

All RequireConfirm results remain SerialWrite. They use the existing confirmation
handler, including the worker's ask/approve/deny choice; strict does not override
that handler. Trusted operations bypass confirmation, including its deny mode.
Other process tools keep their existing policies. A trusted write is **not** made
parallel merely because it needs no confirmation.

The packaged YAML contains the default rule lists with per-rule comments. To
activate them, change only `mode`. To customize, edit `readonly_rules` and
`trusted_rules`; these arrays replace rather than extend other defaults. Omitting
a list or supplying `[]` grants no matches in that category. Omitting all config
uses strict mode with empty lists. A minimal custom example is:

```yaml
config:
  bypass:
    mode: readonly
    readonly_rules:
      - 'pwd([[:blank:]]+-[LP])?'
    trusted_rules: []
```

Default coverage is intentionally parameter-specific:

- Readonly: `pwd`; `ls`; `cat`; bounded `head`/`tail`; `wc`; `sort` without an
  output file; `uniq` with at most one input; `grep`/`rg` with selected search
  flags; `rg --files`; `stat`, `readlink`, and `file` without decompression;
  `du` with selected display flags; `id`, `whoami`, `uname`, plain `date`;
  literal `echo`; `true`/`false`.
- Git: `git --no-pager status` with selected display flags, and
  `git --no-pager diff --no-ext-diff --no-textconv` with selected display flags
  and optional paths after `--`; `git --no-pager log --no-show-signature`
  with selected display/count flags. Plain `git diff` is not bypassed because Git
  can invoke external diff/text conversion programs.
- Trusted writes: `mkdir` with optional `-p`; `cp -n -- SOURCE DESTINATION`;
  `ln -s -- SOURCE DESTINATION`. No replacement flags or recursive copy. These
  allow creating resources, not deleting or overwriting existing content.
- Deletion, ordinary `cp`/`mv`, in-place editors, permission changes, signals,
  destructive Git operations, interpreters, build scripts and package managers
  are not in either allowlist. They still work through normal confirmation.

Patterns are case-sensitive **POSIX extended regexes** (Boost Regex, classic
locale). Each pattern must match the entire trimmed, unexpanded simple command,
with its original quoting retained. Matching a substring or just the executable
name is insufficient. Literal paths in packaged rules cannot start with `-`,
even inside quotes; use `./-filename` when necessary. Unsupported path characters
and flags fall back to confirmation rather than being rejected as tool arguments.

A conservative scanner recognizes single/double quoting and `|`, `&&`, `||`
chains. Every segment must qualify; all segments must be readonly for ReadOnly
scheduling. Otherwise permissive mode requires each segment to match either
category and keeps the whole command serial. Quoted operators are literal text.
The scanner does not expand or rewrite commands. It requires confirmation for
redirection, background jobs, semicolons, newlines, shell groups, assignments,
comments, unquoted globs/tilde, and malformed chains/quotes. Dollars, backticks
and backslashes require confirmation even inside quotes. Shell functions and
control structures are outside the supported subset.

Limits are 4,096 command bytes, 16 simple commands, 32 patterns per list and
1,024 bytes per pattern. A non-recursive regex matcher bounds state exploration
(10,000 states per match) and its backtracking storage (16 blocks). Unsupported
syntax, command limits or matcher failures require confirmation for the entire
command; they never authorize a partly matched chain. Invalid startup config,
including dormant rules, prevents `run_command` registration with a diagnostic.

**This is a heuristic approval policy, not isolation or proof of safety.** PATH,
exported functions, shell startup environment, Git configuration (including
fsmonitor), ripgrep configuration, executable replacements, filesystem objects and symlinks can alter a
program's effects. ReadOnly describes intended command effects, not the absence
of process/session bookkeeping or incidental caches. Paths are not confined to
the configured workspace. A custom broad regex can authorize destructive
commands; operators are responsible for their lists and execution environment.
Use strict mode when those assumptions do not hold.

## Launch

```json
{"executable":"cat","arguments":[],"tty":true,"expected_runtime_milliseconds":0,"auto_release":false}
```

`spawn_process` passes literal argv without shell expansion. Bare executable
names resolve through the assembled child PATH. Explicit paths never fall back
to PATH; relative paths resolve before changing the child's working directory.
Environment entries merge by key, or form the entire environment when
`inherit_environment: false`. An explicit `working_directory` affects only the
child. Invalid paths or unsupported TTY allocation fail visibly.

PowerShell 7 supports pipeline chains with `&&` and `||`. PowerShell 7.3+
preserves embedded quotes and empty arguments for most native programs,
with [legacy exceptions such as cmd.exe](https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.core/about/about_parsing#passing-arguments-to-native-commands).
Windows PowerShell 5.1 can discard those arguments. To run Bash in WSL,
use `spawn_process` and pass the script as one argument after `-c`.
This example prints `[two words]`.

```json
{"executable":"wsl.exe","arguments":["--exec","/bin/bash","-c","printf '[%s]\\n' \"two words\""]}
```

To select a specific distribution, insert `"-d", "Ubuntu"` before `"--exec"`
and substitute its installed name.

`run_command` exposes `command`, `working_directory` and
`expected_runtime_milliseconds` to the model. It uses `-Command` on Windows or `-c` on Linux,
inherits the host environment, and always enables initial auto-release. Use shell
syntax for environment changes, or `spawn_process` for explicit environment/retention.
Its runtime still accepts `tty`, defaulting to false, but this parameter is
omitted from the model-facing schema. Use `spawn_process` for model-requested
terminal allocation. TTY does not add `-i`, launch a login shell or rewrite the
command.

Initial waits default to 5000 ms for spawn and 3000 ms for shell commands. At
the store/tool boundary, zero skips waiting; expiration keeps the child alive.
These are observation windows, not execution deadlines. `finished` means child
exit was observed during the initial wait. `output_complete` means capture
ended, including forced stop or failure; check truncation/error metadata too.
Exit may be followed by another bounded output-drain wait. Nonzero child exit
codes remain ordinary results.

Initial auto-release needs **both** child exit and ended capture. When enabled,
output is copied before release. Running/incompletely captured sessions stay
retained; background completion never schedules another auto-release.

## Pipes and terminals

Leave `tty: false` for ordinary commands, builds, tests, searches and structured
output. A long-running command alone does not need a terminal. Enable TTY only
for programs that require a terminal, interactive prompts or `/dev/tty`.

On Linux, `tty: true` supplies a real controlling terminal with all three child
standard descriptors on its slave. Defaults are canonical input, signal
processing enabled, echo off, 80×24 and TERM=dumb. Explicit spawn environment
TERM overrides that default. Programs can change terminal settings themselves.
Host-only resize exists below the tools; dimensions/profiles are not model args.
Unsupported platforms fail instead of silently selecting pipes.

On Windows 11 24H2 / Server 2025 or later, use `spawn_process` with
`"tty": true` for a ConPTY session. Programs see a Windows console starting
at 80×24. To answer a line prompt, send text ending in a carriage return
(`"input": "hello\r"` in JSON), which represents the Enter key. The child
controls echo and line editing. On a host missing the required API, launch
reports which function is missing.

Terminal output merges stdout/stderr and appears once. It may contain ANSI
sequences, CR redraws, prompts and echoed input. This is a raw terminal stream,
not a reconstructed screen. There is no terminal emulator, ANSI stripping,
automatic query response or browser terminal UI.

## Read, poll and result format

```json
{"session_id":"proc_<store-uuid>_1","full":false,"release":false}
```

Launch, read and poll use one `output` block. Pipe stderr is labelled `[stderr]`;
when both pipes have text, both `[stdout]` and `[stderr]` are included. This does
not reconstruct interleaving between pipes. A stdout-only or terminal result
contains plain output. Metadata uses `[[key]]: value` before the data:

```text
[[session_id]]: proc_<store-uuid>_1
[[state]]: exited
[[tty]]: false
[[output_complete]]: true
[[output_truncated]]: false

output (3 bytes):
ok
```

Other metadata includes exit code when known, process identity, elapsed time,
`input_state`, `input_end_requested`, release outcomes and unexpected `io_error`.
Metadata markers are for human readability, not a security boundary or machine
protocol. Historical results keep their original text and remain displayable.

Default reads and polls consume new output and share per-stream raw-byte
cursors. Concurrent readers can split output; callers should not duplicate reads
when they require deterministic grouping. `full: true` and initial launch output
observe without advancing cursors. `output_bytes_read` is the sum of consumed
raw-byte cursors, not rendered text length. Lower-level callers retain access to
stream identities and raw bytes, including a distinct optional terminal stream.

Each process has one retained-byte budget (64 KiB by default; zero is unlimited),
shared across pipe streams or used by the one terminal stream. Exhaustion stops
retention, not drainage. Reads do not replenish capacity. Forced stop/read
failure also marks potentially incomplete capture. A full read cannot recover
truncated bytes. Truncated tool results include a metadata hint to redirect
potentially large output to a file and read selected portions, without blindly
rerunning commands with side effects. A line-count limit such as `head` does not
bound long lines. This is a per-process raw capture budget, not a cumulative
model-context budget; multi-process polls and tool batches can return more.

At the model-text boundary, valid UTF-8 and control bytes are preserved. Invalid
bytes become U+FFFD, one replacement per invalid byte. A valid incomplete UTF-8
suffix remains unread while that stream can still grow; on EOF or truncation it
is replaced. Capture and cursors count original bytes. Full reads apply the same
projection without moving cursors. Mixing raw consuming reads with text reads
can deliberately split a character; the text reader then replaces orphan bytes.

`poll_process` defaults to a 30000 ms wait for ANY selected session to exit with
ended capture, then reports ALL selected sessions. An empty ID list selects all
retained sessions; unknown IDs are ignored. No matches returns immediately.
`timed_out` also covers empty selections and zero-wait checks. Prefer positive
waits over tight polling; remove completed IDs to avoid repeated immediate returns.
`include_output: false` leaves output cursors unchanged.

Release with `read_process.release` or `poll_process.release_exited` after reading
needed output. A running child cannot be released. Exit alone permits explicit
release even if capture is unfinished: shutdown first allows bounded drainage
and joins I/O, then the final capture is converted to text before removal. Any
remaining incomplete UTF-8 suffix becomes U+FFFD and forced closure is marked
truncated. A refused release of a running child does not finalize its suffix.
Status-only polls with release intentionally discard unread output. IDs are never reused and only resolve in their originating store.
Retained exited sessions still count toward the default 32-session capacity.

## Send and input-end

```json
{"session_id":"proc_<store-uuid>_1","input":"hello\n","end_input":true}
```

At least one action is required: nonempty input, `end_input: true`, or signal
`term`/`kill`. Known argument errors are rejected before effects. Order is input,
then input-end, then signal. `input_admission` and `end_input_admission` report
accepted/closed/unsupported; `bytes_queued` counts only accepted input. Acceptance
never proves delivery or consumption, especially when followed by a signal.

Pipe input-end drains queued bytes then closes stdin. Linux terminal input-end checks
current canonical/EOF settings, flushes a pending unterminated line and requests
EOF while preserving output. It does not physically half-close a PTY or promise
exit. A program may change settings or ignore EOF. `input_end_requested` records
queue acceptance; `input_state` later distinguishes `end_requested`, `ended`,
`unsupported`, `peer_closed`, `stopped` and `failed` (plus startup/open states).
Unsupported raw modes and conflicting control settings remain visible through
read/poll metadata. Unexpected I/O failures also carry `io_error`.

A live Windows terminal reports `end_input_admission: unsupported` immediately.
It keeps accepting input, so the caller can send the program's exit command.
On Windows, `kill` forces direct-child termination. For both pipes and
terminals, combining the unsupported `term` with nonempty `input` or
`end_input: true` rejects the whole call before either input action takes effect.

On Linux, use `term` to request direct-child termination or `kill` to force it, then poll
for exit. These signals do not target a process tree. Terminal control characters
have different foreground-group semantics. Final master close during release or
shutdown may hang up descendant slave holders; it does not prove all descendants
are gone. Worker run cancellation alone does not shut down retained processes.

## Host integration and lifetime

```cpp
auto store = std::make_shared<tools::intrinsic::ProcessSessionStore>(executor);
registry.add(std::make_shared<tools::intrinsic::ProcessToolSet>(store));
// Before stopping the context:
co_await store->shutdown();
```

The optional toolset `AsyncEventBus*` selects the confirmation bus. Without a
handler, RequireConfirm calls are refused. `tools/example/deepseek_chat.cpp` and
`loop/example/deepseek_chat.cpp` use the same dynamically loaded declarations;
`--tools` and `--skill` display the updated contract without a provider request.

The store protects its table with a short mutex and owns a canonical strand per
session. No mutex spans an await. Capture observation and cursor updates are one
strand transaction. Public asynchronous calls may originate on other contexts;
returned observations own their data. Startup failure rolls back the child,
I/O tasks, session publication and capacity reservation.

Shutdown is an explicit, cancellation-shielded lifetime fence: visit every
session, stop input, terminate/reap as possible, bound trailing output drainage,
join tasks and then report the first error. Destructors are a last-resort fallback
requiring a stopped context and joined executor threads, not a substitute for
shutdown. Child exit, capture ending and task joining are separate observations.

Declarations resolve from `SIMPLEX_PROCESS_SCHEMA_DIR`, then
`<exe_dir>/schemas/process`, then the build-time source directory. Missing or
invalid declarations disable the affected tool; missing optional skill guidance
does not remove otherwise valid tools. CMake installs all declarations/skill.

## v0.5 interface migration

- Both launchers support `tty`, default false; only `spawn_process` exposes it
  in the model-facing schema. Old LaunchSpec JSON remains pipe mode.
- `read_process.stream` is removed; use the generic `output` block.
- `send_process.close_input` is replaced by `end_input`.
- `input_closed` is replaced by acceptance-oriented `input_end_requested` and
  explicit admission/runtime states.
- `stdout`, `stderr`, `new_stdout` and `new_stderr` tool blocks become `output`.
- Lower-level raw stream APIs remain available; terminal capture is optional and
  is never duplicated into stdout/stderr. Rebuild C++ hosts/plugins together.

Tests cover YAML/settled-query agreement, approval and scheduling, real pipe/PTY
execution, delta/full/poll cursors, UTF-8 projection, input admission, unsupported
EOF, lifecycle rollback and shared capture limits. Final integration coverage:

- `hub/test/e2e/process-tty.test.js`: real worker, approval, cancellation without
  destroying an existing terminal, ordered input/EOF, merged output, panel text
  parsing and final release.
- `core/test/test_lifecycle_container.py`: terminal IDs across worker restart,
  exclusive ownership, terminal child reaping and descendant-held pipe shutdown.
- `installed_terminal_runtime` in `test_tools`: execute both backends from the
  staged installation; repeated PTY allocation failures roll back without
  breaking pipe launches when `SIMPLEX_TEST_NO_PTY=1`.
- CI's staged-runtime matrix hides source declarations and exercises the installed
  tools on Ubuntu 22.04 and AlmaLinux 9. Hub E2E also mounts an empty `/dev/pts`
  in a disposable runtime container to exercise actual terminal unavailability.

Run the negative test only in a container whose devpts has intentionally been
masked. Setting the expectation on a normal host is a test failure, not a backend
configuration switch. The release package contains no test executable; CI copies
it into its temporary staged layout for this check.
