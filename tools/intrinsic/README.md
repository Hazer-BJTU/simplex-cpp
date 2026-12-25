# tools/intrinsic

The host's own built-in tools — the ones a host offers without loading
anything, as opposed to the plugin-provided tools the extension framework
brings.

The [`modality_assist` toolset](toolsets/modality_assist/README.md) is an intrinsic
with an injected model dependency. Core registers it only when its optional
`modality_assist_model` is loaded; its single tool interprets local images in
isolated auxiliary exchanges and returns text to the driver.

Organised the way `llm/` organises its providers: a shared core at this level,
one self-contained package per toolset under `toolsets/`, each with its own
`include/` + `src/` + `test/` and its own library. One deliberate difference
from a provider, though — **an intrinsic toolset is not a plugin.** There is no
`ExtensionContext`, no signed factory and no `dlopen`: a toolset is a shared
library the host links directly, constructs, and hands to its `ToolRegistry`.
The plugin machinery buys dynamic discovery, which is exactly what "built in"
does not need.

```
tools/intrinsic/
  include/tools/intrinsic/     the shared core (tools_intrinsic)
    tool_base.hpp              IntrinsicTool / DeclaredTool
    tool_declaration.hpp       the YAML declaration loader (per tool)
    skill_declaration.hpp      the YAML skill loader (per toolset)
    toolset_base.hpp
  src/  test/
  toolsets/
    process/                   process management (tools_intrinsic_process)
      include/tools/intrinsic/process/
      schemas/                 one *.yaml declaration per tool, plus skill.yaml
      src/  test/  README.md
```

## The shared core — `tools_intrinsic` (libintrinsic_tools.so)

What a toolset would otherwise re-solve, so the next family inherits it instead
of copying it. It plays the part `llm_iface` plus the protocol adapters play for
a provider.

**`tool_base.hpp` — `IntrinsicTool`.** The `Invocable`'s storage (`get_details()`
returns a reference by contract, so the description has to live somewhere the
tool owns); the argument accessors; the JSON-Schema builders; and the routing of
a `RequireConfirm` confirmation at a chosen event bus, so a component — or a test — can keep its confirmations to itself rather
than subscribing to the process-wide bus where a handler would answer for
everyone.

The accessors **refuse rather than coerce**, which is the rule worth knowing
before writing a tool: a `"false"` string is truthy under every coercion rule,
so a coerced boolean hands a model the opposite of what it asked for with
nothing in the result to explain it. Integers accept both of nlohmann's integer
kinds and check the sign separately — a plain positive literal is stored as
*signed*, so a check written only against `is_number_unsigned()` rejects every
ordinary value. Lists are checked element by element so a bad entry names its
own index.

They come in two families, and `ensure_arguments()` wants the second:
`optional_*` **read** (for `invoke()`), and `settle_*` read, validate and
**write the default back into the query**. The settled query is what the
security policy judges, what a human confirmer is shown, what `invoke()` reads
and what the returned record carries — so a default the tool merely knew about
would mean all four saw a different call from the one that ran. A call whose
`arguments` is not a JSON object is refused rather than settled as "every
property absent".

**`tool_result.hpp` — `ToolResult`.** Each record starts with plain metadata
lines (`[[name]]: value`), followed by a blank line and named literal output blocks.
Fields and concise hints always precede output, even if added later by the tool.
Shared field formatting lives in [`utils/textformat`](../../utils/textformat).
There are no Markdown headings or fences; output is not escaped. `separate()`
starts a new record. The shared helpers are covered by the dynamic toolset ABI; rebuild tool plugins
together with the host (currently ABI v4). See [process result examples](toolsets/process/#the-result-shape).

**`tool_declaration.hpp` — the declaration loader.** A tool's name, description
and argument schema are the whole of what a model is told about it, and they are
a document rather than code: one YAML file per tool, kept in the toolset's own
package next to the sources it describes. `load_tool_declaration()` reads and
validates one — a mapping, with a non-empty `name`, a non-empty `description`
and an object-typed `argument_schema` — and `try_load_tool_declaration()` is the
form a tool uses, which reports the failure through the log and answers nothing
so the tool is left unnamed and its set skips it. An optional top-level `config`
mapping (omitted means `{}`) is retained separately as host-side construction
settings. Explicit null/scalar/sequence config is invalid. Nested values use the
shared YAML-to-JSON conversion unchanged; the argument-schema vocabulary does
not apply. Concrete tools validate all supported keys, types, ranges and defaults.
Host config never becomes part of Invocable, arguments, skill text or state.

After checking the project's declaration rules, the loader validates
`argument_schema` against the embedded JSON Schema Draft 7 meta-schema.
This offline check runs at load time. Each tool's `ensure_arguments()`
continues to validate and settle individual calls.

The schema's vocabulary is **closed**, because that subtree goes to a provider
verbatim: `type` (`string` / `boolean` / `integer` / `array` / `object`), a
`description` on every named property, scalar/string-list `default` and `enum`,
`minimum`, `maximum`, `minLength`, `maxLength`, `pattern`, `minItems`, `maxItems`, `items`, and
a top-level `anyOf` for rules spanning properties. Object members and object-array
items are checked recursively, to at most 32 levels. Opaque provider/extras objects
can omit properties; object defaults/enums are not supported. Alternatives add
requirements or explicit absence predicates (`not` with one required property,
or an `anyOf` of such predicates). Every alternative states a `required` list;
`required: []` is valid when accompanied by a checked `not` absence predicate.
Property narrowings may use `enum`, `minimum`, `maximum`, `minLength`, `maxLength`,
`pattern`, `minItems`, and `maxItems`, subject to the property's type. Each is checked against
its kind and against the others — an enum member below the declared minimum, a default outside its own
enum, an array without `items` are all refusals — and so is any keyword the
loader does not know, by name. A declaration that would reach a model as a
contract nothing here could check fails at load time instead.

`minLength`, `maxLength` and `pattern` operate on Unicode code points, including
supplementary-plane characters. The same matcher checks defaults, enum members
and live arguments. Combining sequences can span multiple code points. Explicit
tool argument and transport byte budgets remain separate constraints.

Use the portable ECMAScript subset for `pattern`. It supports literals, ranges
such as `[一-龥]`, anchors, alternation, greedy and lazy quantifiers, capturing
and noncapturing groups, and positive and negative lookahead. Use `\uXXXX`
or a surrogate pair for escaped Unicode characters. Use `\.` or `[.]` for a
literal dot. The wildcard `.` matches one code point except LF, CR, U+2028
and U+2029. Both YAML and inline declarations reject unsupported constructs
such as inline flags (`(?i)`), atomic groups, backreferences, possessive
quantifiers and POSIX character classes at startup. Providers receive the
original pattern.

What the loader does **not** read is as much a part of the design as what it
does: an `InvokeType`/`InvokeSecurity` pair may be written in the file for the
reader, and it is ignored, because those are behaviour — `write_attributes()`
owns them, and a declaration file that could quietly change a security decision
would be a way to change policy without a code review. A test pinning the file
against the implementation is what keeps the readable half honest. See
**[toolsets/process/](toolsets/process/)** for a toolset that uses it throughout.

**`tool_base.hpp` — `DeclaredTool`.** The `IntrinsicTool` whose Invocable comes
from such a file: a tool names its declaration, and a configurable tool calls
`initialize_configuration()` from its derived constructor body. The callback
receives a const owned snapshot, validates settings and commits typed members.
`configuration_error(field, reason)` names the source file and `/config/<field>`;
initialization failure is logged and clears the tool's advertised name, so even
a partially initialized derived object cannot register. Other exceptions are
reported without dumping their values. `build()` refuses nonempty configuration
that has no initializer; overriding it requires chaining to `DeclaredTool::build()`.
Everything else — argument validation, type/security, work — stays in C++. A file that
cannot be loaded leaves the tool unnamed, which is how `register_tools()` skips
it rather than advertising a schema nobody could find. Each tool reads YAML once;
existing instances keep their snapshot when the file changes. No generic merging
with invocation arguments, hot reload or new search paths is introduced.
[`read_text`](toolsets/reading/README.md#host-configuration) is the first consumer:
its configured file/output limits preserve the existing defaults.

**`skill_declaration.hpp` — the skill loader, one level up.** A tool's
declaration says what one call does; nothing in the set of them says how they
are
used *together* — which call comes first, what the ordinary path looks like,
which of two overlapping calls to prefer. That prose is a toolset's **skill**,
one YAML document per set (a `name`, an optional `title` and `description`,
`keywords`, and the `text` a model reads), and `load_skill_declaration()` reads
and validates it just as the tool loader does its own — with `try_load_skill_declaration()`
as the form a set uses. Unlike a tool declaration it is **advice, not
capability**: a file that cannot be read is reported and the set carries no
skill, while every tool stays routable, because a model that was never told how
the tools fit together can still call all of them. `ToolSet::skill()` hands it
back and `ToolSet::inject_skill()` appends it to a system prompt as one section
(`ToolRegistry::inject_skills()` does that for every registered set); the type,
the section-naming rule and the injection contract are
`tools/include/tools/tool_skill.hpp`. A test should hold the file against the
set that ships it — the process toolset's suite requires every registered tool to
be named in the text — and the process README's skill section is the worked
example of what belongs in one.

**`toolset_base.hpp` — `IntrinsicToolSet`.** The ordered catalogue `get_tools()`
hands out, the name→tool table `dispatch()` routes by, the tools'
`build()`/`release()` lifecycle, and the set's skill (`load_skill()` reads the
document, `skill()` answers it). Two containers on purpose: order is what the
model reads, lookup is what routing needs — the same split `ToolRegistry` makes
one level up. A tool whose `build()` refuses, or whose name is empty or already
taken, is left out of both, so the catalogue never promises what routing cannot
answer.

A tool that does not arrive costs itself and no more — but a family of tools can
be left half-offered that way, and *that* is a state worth naming. A set may
therefore declare its **capability groups** (`declare_capability_group()`): a
group that came out partial is one error line naming the group, the count and
every missing member, and `capability_groups()` answers the same thing for a
host that wants to act on it. Registration itself stays per tool — dropping the
tools that did arrive is the host's decision, not this class's.

It deliberately does **not** override `prepare()` / `execute()`. Those carry the
invocation layer's checkpoint sequence and failure contracts (`prepare()` throws
only `InvokeException`, `execute()` never throws), and an in-process set has no
reason to want a different sequence.

A toolset package therefore supplies only its domain: its tools, their
declarations, its skill, and whatever state they share.

## Toolsets

- **[toolsets/editing/](toolsets/editing/)** — confirmed, byte-exact replacement
  of one unique text span in an existing file. Its before/after previews use
  aligned line numbers and change markers. The worker registers it by default.

- **[toolsets/archive_memory/](toolsets/archive_memory/)** — session-scoped
  `memory_search` / `memory_fetch`, loaded by the worker only with enabled SQLite
  persistence. Uses an injected archive reader and storage executor; JSON stores
  and disabled persistence do not expose these tools.

- **[toolsets/reading/](toolsets/reading/)** — file reading, currently `read_text`
  with line and byte selection. Future multimodal readers belong here; editing
  remains separate. The worker registers this set and injects its skill by default.

- **[toolsets/process/](toolsets/process/)** — process management: `spawn_process`
  (one program, arguments verbatim) / `run_command` (one command line, through the
  platform's shell) / `poll_process` / `read_process` / `send_process`, over a
  session table that gives each child a name a model can return to across turns.
  See its own README.

## Adding a toolset

1. `toolsets/<name>/` with `include/tools/intrinsic/<name>/`, `schemas/`,
   `src/`, `test/`, a `CMakeLists.txt` and a `README.md`.
2. Derive the tools from `IntrinsicTool` (adding a family-specific base if they
   share arguments, as `ProcessToolBase` does for its session id) and the set
   from `IntrinsicToolSet` — supply `name()` and call `register_tools()`. A tool
   that declares itself in YAML derives from `DeclaredTool` instead and names its
   file; the package resolves the directory once, in a `schemas.hpp` of its own,
   and hands the library the path through a CMake compile definition with an
   environment override for deployments (see `toolsets/process/schemas.hpp`).
3. Write the set's `schemas/skill.yaml` — how the tools are used together, which
   is what the per-tool files cannot say — and call `load_skill()` from the
   derived constructor after `register_tools()`; a set that genuinely has
   nothing to say about that may skip it, and the model is then told only what
   each tool does. Put each tool's name, description and argument schema in its
   own YAML file, and declare its `InvokeType` and `InvokeSecurity` in
   `write_attributes()`; check
   every argument in `ensure_arguments()` — never in `invoke()`, because the
   security check and the human confirmation must see settled arguments. Use the
   `settle_*` accessors there, so the defaults are part of the query both of
   those read. `InvokeType` describes the effect a call has OUTSIDE the host —
   the definition of the three values is at the enum itself
   (`dataclass/model_io.hpp`, `InvokeType`), because a toolset answers that
   question rather than getting its own version of it. A tool whose only changes
   are to its own component's state is `ReadOnly` **provided that component is
   safe to use concurrently**: the component owns that, the scheduler does not. A
   call that changes the world (starts something, writes to it, ends it) is a
   write, and `SerialWrite` when the order between two of them is observable out
   there.
4. Test the pair: load each declaration and ask the implementation the same
   questions the document answers (the declared kinds, defaults — in both
   directions, so a default the file drops is caught as well as one it states
   wrongly — enum members, minimums, maximums, minLengths, element types, `anyOf`
   alternatives and `required`), each clause from BOTH sides, so "the
   implementation restricts something here" is never mistaken for "the
   declaration and the implementation agree". That check is generic over a
   toolset, and `toolsets/process/test/test_tools.cpp` is the worked example.
   Hold the skill against the set too: that it loads, that every tool the set
   registered is named in its text, and that it arrives in a prompt unchanged —
   a rename that misses the file would otherwise leave a model following
   instructions about a call that no longer exists.
5. If the tools are a capability family — offered together or not at all — say so
   with `declare_capability_group()` after `register_tools()`, so a package that
   lost one declaration is reported as a degraded family rather than as healthy
   tools with one odd log line.
6. `add_subdirectory(toolsets/<name>)` in this directory's `CMakeLists.txt`;
   link `tools_intrinsic`, and build SHARED for the ABI reason below.

## Why the libraries are SHARED

Per `docs/abi-context.md`: hosts and dlopened plugins may both subclass these
classes or catch their exceptions, so the vague-linkage symbols (typeinfo,
vtables, inline members) must resolve to one authoritative copy per process.
Static linking would give every module its own copy and break
catch-by-type-identity — the same reasoning behind the shared protocol adapters
and the shared async runtime.

## Optional hub remote calls

[`hub_remote_call`](toolsets/hub_remote_call/README.md) binds a fixed set of
native adapters and inline declarations from `hub_remote_call.tools` at startup.
Omitting the list keeps plan, ask_user and subagent fork/send/receive.
The shared client connects only when invoked. Generic bindings validate and
settle calls before approval and decode ordered records or one native Content part.
