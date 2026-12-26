/**
 * @file folding a transcript into rounds.
 *
 * The old panel gave every event its own card, in arrival order, so a
 * conversation was a flat stream in which `persisted` and `input_committed`
 * sat at the same weight as the model's answer. This module is the layer that
 * was missing: it decides what belongs to what, so the renderer can draw a
 * turn — the operator's message, the model's replies, the tools it asked for,
 * the results — as one readable unit.
 *
 * It is a pure function of the transcript and the open prompts, which is what
 * makes it testable under `node --test` and keeps the renderer free of
 * `if (envelope.event === …)` chains.
 *
 * Three things it deliberately does not invent:
 *
 * - **Per-run model.** Neither `model_response` nor the `status` object names
 *   the model, so a round cannot say which one produced it. The model is
 *   session-level and belongs in the header.
 * - **Tool duration.** No per-tool start or finish event exists in the worker
 *   protocol. A round reports the wall clock from its first envelope to its
 *   last, and — when a tool's own output reports one — the process runtime the
 *   worker measured itself. Both are labelled as what they are.
 * - **A success flag.** The protocol has none: a result is a failure only when
 *   the tool framework annotated one, and "not executed" is a third state.
 */
import type { ConfirmationPrompt, HistoryTurn, RequestRecord, WorkerEnvelope } from '../../../ui/index.ts';
import { omittedToolItems, toolOmissionCount } from '../../../shared/tool-batches.ts';
import { parseCompactResult, type CompactResult } from '../state/compact.ts';
import type {
    EventItem,
    NoteItem,
    OutboxItem,
    RequestItem,
    TranscriptItem,
} from '../state/view.ts';
import {
    callView,
    clockOf,
    contentText,
    costLine,
    obj,
    partsText,
    resultView,
    sinceMs,
    str,
    type CallView,
    type ResultView,
} from './content.ts';
import { parseToolOutput, type ToolOutput } from './toolOutput.ts';

/** Where a proposed call has got to. */
export type CallStatus =
    /** A prompt is open: the call is waiting for a decision. */
    | 'pending'
    /** Proposed, and no result or prompt yet. */
    | 'running'
    | 'ok'
    | 'failed'
    /** The loop did not dispatch it; not an execution and not a failure. */
    | 'skipped'
    | 'cancelled'
    /** The run finished without a result for this call. */
    | 'unknown';

/** One tool call, with whatever has happened to it so far. */
export interface ToolCall {
    readonly key: string;
    readonly id: string;
    readonly name: string;
    readonly args: unknown;
    /** The settled classification when a result exists, the proposed one before. */
    readonly security: string;
    readonly scheduling: string;
    readonly status: CallStatus;
    readonly result: ResultView | null;
    /** A retained result without an unambiguous proposal; never guessed by order. */
    readonly unmatched?: boolean;
    /** The result text, read for structure. Null until a result arrives. */
    readonly output: ToolOutput | null;
    readonly prompt: ConfirmationPrompt | null;
    /** The runtime the tool itself reported, when it reported one. */
    readonly reportedMs: number | null;
    /** Wall clock from the proposing envelope to the result, or null. */
    readonly elapsedMs: number | null;
}

/** One complete model response. */
export interface AssistantBlock {
    readonly key: string;
    readonly envelope: WorkerEnvelope;
    readonly text: string;
    readonly reasoning: string;
    readonly cost: string;
    readonly tokens: number | null;
    readonly clock: string;
    /** Keys of the calls this response proposed. */
    readonly callIds: readonly string[];
    /** A display-only fallback; live tool cards stay in the execution round. */
    readonly historyStep?: HistoryTurn['steps'][number];
}

/** Something the worker or the panel reported as a problem. */
export interface Problem {
    readonly key: string;
    readonly label: string;
    readonly text: string;
    readonly tone: 'warn' | 'error';
    /** Which event produced it; used to fold diagnostics into a run failure. */
    readonly source: 'input_rejected' | 'error' | 'export_error' | 'unknown';
}

/** Settled run failure, with optional classification from newer workers. */
export interface RunFailure {
    readonly stage: 'model_request' | 'other';
    readonly operation?: 'compact' | 'auto_compact';
    readonly canContinue: boolean;
    readonly error: string;
    /** The worker stopped instead of emitting run_finished. */
    readonly terminal?: boolean;
    /** Nonterminal diagnostics that belong to the same failed run. */
    readonly diagnostics?: readonly string[];
}

/**
 * The order things happened in, within one round.
 *
 * Presentation groups messages and tools, while this sequence also retains
 * boundaries used to position restored responses. Protocol entries are not
 * rendered inline; they remain essential for replay and execution identity.
 */
export type TimelineEntry =
    | { readonly kind: 'steer'; readonly key: string; readonly items: readonly OutboxItem[];
        readonly requestIds?: readonly string[];
        readonly source?: { worker_id: string; request_id: string; run_id: string };
        readonly historical?: HistoryTurn }
    | { readonly kind: 'compact'; readonly key: string }
    | { readonly kind: 'protocol'; readonly key: string }
    | { readonly kind: 'assistant'; readonly key: string }
    | { readonly kind: 'problem'; readonly key: string }
    /** A batch of calls no model response claimed. */
    | { readonly kind: 'calls'; readonly key: string }
    /** Display omissions describe hidden entries, never an execution outcome. */
    | { readonly kind: 'tool_omission'; readonly key: string; readonly count: number; readonly category: 'calls' | 'results' }
    /** A note the panel itself added. */
    | { readonly kind: 'note'; readonly key: string };

/** One turn: an input, everything it caused, and how it settled. */
export interface Round {
    readonly key: string;
    /** Retained item identities for DOM continuity, never execution correlation. */
    readonly sourceKeys: readonly string[];
    /** 0 for the loose items before the first run, then 1, 2, 3 … in run order. */
    readonly index: number;
    readonly kind: 'prelude' | 'run';
    readonly input: OutboxItem | null;
    /** An admission replayed from the hub, whose text the protocol does not carry. */
    readonly admitted: EventItem | null;
    /** A continuation uses the worker's state and has no user message. */
    readonly continued: boolean;
    readonly compacting: boolean;
    readonly compactResult: CompactResult | null;
    readonly assistant: readonly AssistantBlock[];
    readonly calls: readonly ToolCall[];
    readonly problems: readonly Problem[];
    /** What happened, in order. */
    readonly timeline: readonly TimelineEntry[];
    /** Execution identities and boundaries retained for history reconciliation. */
    readonly protocol: readonly EventItem[];
    readonly notes: readonly NoteItem[];
    readonly requests: readonly RequestItem[];
    /** `run_finished`'s status, or `''` while the run is still open. */
    readonly status: string;
    readonly failure: RunFailure | null;
    readonly exchanges: number | null;
    readonly tokens: number | null;
    /** Wall clock from the round's first envelope to its last. */
    readonly wallMs: number | null;
    readonly open: boolean;
    readonly clock: string;
}

/** Bookkeeping events: real, but not conversation. */
const PROTOCOL_EVENTS = new Set([
    'ready', 'status', 'options', 'input_committed', 'run_started',
    'persisted', 'run_finished',
]);

/** Events whose payload is a problem report rather than content. */
const PROBLEM_EVENTS = new Set(['input_rejected', 'error', 'export_error']);

/** Drafts carry the prompt index so a call can find its own approval. */
interface Prompts {
    readonly byId: ReadonlyMap<string, ConfirmationPrompt>;
    readonly byName: ReadonlyMap<string, ConfirmationPrompt>;
}

/** A mutable draft, so the fold can be written in reading order. */
interface Draft {
    key: string;
    sourceKeys: string[];
    index: number;
    kind: 'prelude' | 'run';
    /** Wire identities are scoped to a worker; pending inputs have no run ID. */
    requestId: string;
    workerId: string;
    runId: string;
    /** Includes continuations/compactions, which do not render a user bubble. */
    localInput: OutboxItem | null;
    input: OutboxItem | null;
    admitted: EventItem | null;
    continued: boolean;
    compacting: boolean;
    compactResult: CompactResult | null;
    assistant: AssistantBlock[];
    calls: ToolCall[];
    /** Stable slots survive replacing a call with its settled presentation. */
    callByKey: Map<string, number>;
    /** First retained occurrence, including a result whose proposal was evicted. */
    callById: Map<string, number>;
    /** Only unresolved ID-less proposals participate in legacy result matching. */
    legacyByName: Map<string, Set<number>>;
    /** Incremental union of the call keys claimed by all model responses. */
    claimedCalls: Set<string>;
    /** Latest response's membership, for paired omission-notice accounting. */
    latestModelCalls: Set<string>;
    problems: Problem[];
    timeline: TimelineEntry[];
    protocol: EventItem[];
    notes: NoteItem[];
    requests: RequestItem[];
    status: string;
    failure: RunFailure | null;
    exchanges: number | null;
    tokens: number | null;
    firstAt: number | null;
    lastAt: number | null;
    open: boolean;
    clock: string;
    /** When each call was proposed, so its result can be timed against it. */
    proposedAt: Map<string, number | null>;
    /** Calls whose result has already been attached. */
    settled: Set<string>;
    /** Only the next dispatch batch may echo the latest model's legacy calls. */
    pendingCallBatch: string[] | null;
}

function newDraft(key: string, index: number, kind: 'prelude' | 'run'): Draft {
    return {
        key,
        sourceKeys: [],
        index,
        kind,
        requestId: '',
        workerId: '',
        runId: '',
        localInput: null,
        input: null,
        admitted: null,
        continued: false,
        compacting: false,
        compactResult: null,
        assistant: [],
        calls: [],
        callByKey: new Map(),
        callById: new Map(),
        legacyByName: new Map(),
        claimedCalls: new Set(),
        latestModelCalls: new Set(),
        problems: [],
        timeline: [],
        protocol: [],
        notes: [],
        requests: [],
        status: '',
        failure: null,
        exchanges: null,
        tokens: null,
        firstAt: null,
        lastAt: null,
        open: kind === 'run',
        clock: '',
        proposedAt: new Map(),
        settled: new Set(),
        pendingCallBatch: null,
    };
}

/** Read a millisecond timestamp, or null. */
function stampOf(envelope: WorkerEnvelope): number | null {
    const at = Date.parse(str(envelope.received_at));
    return Number.isNaN(at) ? null : at;
}

/**
 * Compare JSON arguments without depending on object key order or recursion.
 * Legacy correlation is best effort: excessive depth/work refuses a match.
 * ID-bearing calls never need this comparison.
 */
function sameArguments(left: unknown, right: unknown): boolean {
    const pending: [unknown, unknown, number][] = [[left, right, 0]];
    let budget = 4096;
    while (pending.length > 0) {
        if (--budget < 0) return false;
        const [a, b, depth] = pending.pop()!;
        if (Object.is(a, b)) continue;
        if (depth >= 32 || a === null || b === null
            || typeof a !== 'object' || typeof b !== 'object'
            || Array.isArray(a) !== Array.isArray(b)) return false;
        const before = a as Record<string, unknown>;
        const after = b as Record<string, unknown>;
        const keys = Object.keys(before);
        if (keys.length !== Object.keys(after).length || keys.length > budget) return false;
        for (const key of keys) {
            if (!Object.hasOwn(after, key)) return false;
            pending.push([before[key], after[key], depth + 1]);
        }
    }
    return true;
}

/** Settle a call's status from everything known about it. */
function statusOf(
    result: ResultView | null,
    prompt: ConfirmationPrompt | null,
    finished: boolean,
): CallStatus {
    if (prompt && prompt.settled_at === null) return 'pending';
    if (result) {
        if (result.cancelled) return 'cancelled';
        if (result.skipped) return 'skipped';
        return result.error ? 'failed' : 'ok';
    }
    if (finished) return 'unknown';
    return 'running';
}

/**
 * Fold nonterminal diagnostics into the failure that settled the same run.
 *
 * A run can emit an `error` event and then a structured `run_finished` failure;
 * rendering both as separate red boxes repeats the same incident. The raw
 * diagnostic is not discarded: it moves into the failure's details. Without a
 * structured failure object (older workers), the diagnostic stays visible on
 * its own, because there is nothing authoritative to merge it into.
 */
function absorbDiagnostics(run: Draft, failure: RunFailure, structured: boolean): RunFailure {
    if (!structured) return failure;
    const absorbed = run.problems.filter((problem) => problem.source === 'error');
    if (absorbed.length === 0) return failure;
    const keys = new Set(absorbed.map((problem) => problem.key));
    run.problems = run.problems.filter((problem) => !keys.has(problem.key));
    run.timeline = run.timeline.filter((entry) => (
        entry.kind !== 'problem' || !keys.has(entry.key)
    ));
    return { ...failure, diagnostics: absorbed.map((problem) => problem.text) };
}

/**
 * The open prompt that answers a proposed call.
 *
 * A call that carries an id is matched only by id: matching it by name as well
 * would hand one call's approval to another call of the same tool, and a prompt
 * is the one thing here that grants something.
 */
function promptFor(prompts: Prompts, view: CallView): ConfirmationPrompt | null {
    if (view.id) return prompts.byId.get(view.id) ?? null;
    return prompts.byName.get(view.name) ?? null;
}

/**
 * Per-projection parsing caches. Weak keys follow immutable event lifetimes:
 * trimming/replacing a transcript never retains its arguments or output here.
 * The uncached fold remains the correctness reference.
 */
export class RoundDerivations {
    private readonly results = new WeakMap<WorkerEnvelope, ResultView[]>();
    private readonly outputs = new WeakMap<ResultView, ToolOutput>();

    resultsOf(envelope: WorkerEnvelope): ResultView[] {
        let result = this.results.get(envelope);
        if (!result) {
            result = resultsOf(envelope);
            this.results.set(envelope, result);
        }
        return result;
    }

    outputOf(result: ResultView): ToolOutput {
        let output = this.outputs.get(result);
        if (!output) {
            output = parseToolOutput(result.text);
            this.outputs.set(result, output);
        }
        return output;
    }
}

/** Read the calls a model response proposed. */
function invokesOf(envelope: WorkerEnvelope): CallView[] {
    const message = obj(envelope.data) ?? {};
    return Array.isArray(message.invokes)
        ? message.invokes.filter(item => toolOmissionCount(item) === 0).map(callView) : [];
}

/** Read a `tool_calls` batch. */
function batchOf(envelope: WorkerEnvelope): CallView[] {
    return Array.isArray(envelope.data)
        ? envelope.data.filter(item => toolOmissionCount(item) === 0).map(callView) : [];
}

/** Read a `tool_results` batch, in the shape core actually sends. */
function resultsOf(envelope: WorkerEnvelope): ResultView[] {
    return Array.isArray(envelope.data)
        ? envelope.data.filter(item => toolOmissionCount(item) === 0).map(resultView) : [];
}

/**
 * Append in presentation order and index its stable slot. Key/ID lookup keeps
 * the first retained occurrence, matching the previous linear lookup even if
 * malformed/replayed data supplies a proposal after an orphan result. Orphan
 * results never become candidates for ID-less proposal matching.
 */
function appendCall(draft: Draft, call: ToolCall): void {
    const slot = draft.calls.length;
    draft.calls.push(call);
    if (!draft.callByKey.has(call.key)) draft.callByKey.set(call.key, slot);
    if (call.id && !draft.callById.has(call.id)) draft.callById.set(call.id, slot);
    if (!call.id && !call.result) {
        let slots = draft.legacyByName.get(call.name);
        if (!slots) {
            slots = new Set();
            draft.legacyByName.set(call.name, slots);
        }
        slots.add(slot);
    }
}

/**
 * Add a batch of proposed calls to a round, merging by identity.
 *
 * `tool_calls` and `model_response.invokes` describe the same batch: core emits
 * the response containing the calls and then a `tool_calls` event for it. The
 * old panel drew a card for each, so one `run_command` appeared twice. They are
 * merged by id. For older workers without ids, the next dispatch batch can
 * reuse proposal keys only if the whole ordered batch matches names and
 * arguments. Otherwise each legacy call gets an event/position key, independent
 * of preceding calls and stable across re-folds. This never merges repeated
 * identical calls from separate model exchanges.
 */
function addCalls(
    draft: Draft,
    prompts: Prompts,
    views: readonly CallView[],
    item: EventItem,
    pairedKeys?: readonly string[],
): string[] {
    const keys: string[] = [];
    for (const [ordinal, view] of views.entries()) {
        const key = view.id || pairedKeys?.[ordinal]
            || JSON.stringify(['legacy-call', sourceKey(item), ordinal]);
        keys.push(key);
        if (draft.callByKey.has(key)) continue;
        const prompt = promptFor(prompts, view);
        appendCall(draft, {
            key,
            id: view.id,
            name: view.name,
            args: view.args,
            security: view.security,
            scheduling: view.scheduling,
            status: statusOf(null, prompt, false),
            result: null,
            output: null,
            prompt,
            reportedMs: null,
            elapsedMs: null,
        });
        draft.proposedAt.set(key, stampOf(item.envelope));
    }
    return keys;
}

/** Consume a single possible model/dispatch echo, never a previous exchange. */
function pairedCallKeys(draft: Draft, views: readonly CallView[], omitted: number): readonly string[] | undefined {
    const keys = draft.pendingCallBatch;
    draft.pendingCallBatch = null;
    const model = draft.assistant.at(-1);
    if (!keys || !model || keys.length !== views.length
        || omittedToolItems(obj(model.envelope.data)?.invokes) !== omitted) return undefined;
    const matches = views.every((view, index) => {
        const slot = draft.callByKey.get(keys[index]!);
        const call = slot === undefined ? undefined : draft.calls[slot];
        if (!call || draft.settled.has(call.key)) return false;
        if (view.id || call.id) return view.id === call.id;
        return view.name === call.name && sameArguments(view.args, call.args);
    });
    return matches ? keys : undefined;
}

/** Attach a settled result to its call. */
function settle(
    draft: Draft,
    call: ToolCall,
    result: ResultView,
    envelope: WorkerEnvelope,
    derivations?: RoundDerivations,
): ToolCall {
    const output = derivations?.outputOf(result) ?? parseToolOutput(result.text);
    const proposedAt = draft.proposedAt.get(call.key);
    return {
        ...call,
        // The result's call has been through security evaluation; the proposed
        // one had not, and the protocol warns against reading authority from it.
        security: result.security || call.security,
        result,
        output,
        status: statusOf(result, call.prompt, true),
        reportedMs: output.kind === 'document' ? output.document.reportedMs : null,
        elapsedMs: proposedAt === undefined || proposedAt === null
            ? null
            : sinceMs(envelope, proposedAt),
    };
}

/**
 * Match a result to the call it answers.
 *
 * Ids are the protocol's own correlation and are used whenever both sides have
 * one. An id-less result needs exactly one unsettled id-less proposal with the
 * same name and, when supplied, equal arguments. Missing/ambiguous evidence is
 * displayed separately, never attached by arrival order or to an identified
 * call. A complete id-less batch is still ambiguous if its calls are identical.
 */
function matchCall(draft: Draft, result: ResultView): number | null {
    if (result.id) return draft.callById.get(result.id) ?? null;
    let match: number | null = null;
    for (const slot of draft.legacyByName.get(result.name) ?? []) {
        const call = draft.calls[slot]!;
        if (result.args !== undefined && !sameArguments(call.args, result.args)) continue;
        if (match !== null) return null;
        match = slot;
    }
    return match;
}

/** Stable retained identity, scoped independently of reused execution IDs. */
function sourceKey(item: TranscriptItem): string {
    if (item.kind !== 'event') return JSON.stringify([item.kind, item.id]);
    const sequence = item.envelope.sequence;
    return JSON.stringify(['event', item.epoch, str(item.envelope.session_id),
        str(item.envelope.worker_id),
        typeof sequence === 'number' && Number.isSafeInteger(sequence) ? sequence : item.id]);
}

/** Track retained evidence and the envelope's time span. */
function track(draft: Draft, item: EventItem): void {
    draft.sourceKeys.push(sourceKey(item));
    const envelope = item.envelope;
    if (!draft.clock) draft.clock = clockOf(envelope);
    const at = stampOf(envelope);
    if (at === null) return;
    if (draft.firstAt === null || at < draft.firstAt) draft.firstAt = at;
    if (draft.lastAt === null || at > draft.lastAt) draft.lastAt = at;
}

/**
 * Associate inputs and execution independently of their arrival order.
 *
 * A locally sent input or Hub request record gets its own pending draft. It
 * becomes a numbered run only when a worker execution event identifies it.
 * Incoming run IDs take precedence over request IDs, and both are scoped by
 * worker ID so a restarted worker cannot inherit an earlier run's results.
 * Rejections use data.request_id and never select the active run, including
 * envelopes from older workers that still echo the last admitted run ID.
 */
class RoundGrouping {
    private readonly drafts: Draft[] = [];
    private readonly byRun = new Map<string, Draft>();
    private readonly byRequest = new Map<string, Draft>();
    private readonly inputs = new Map<string, Draft[]>();
    private current: Draft | null = null;
    private loose: Draft | null = null;
    private runCount = 0;

    private identity(worker: string, id: string): string {
        return JSON.stringify([worker, id]);
    }

    private create(requestId = ''): Draft {
        const draft = newDraft(`round-${this.drafts.length}`, 0, 'prelude');
        draft.requestId = requestId;
        this.drafts.push(draft);
        if (requestId) {
            const candidates = this.inputs.get(requestId) ?? [];
            candidates.push(draft);
            this.inputs.set(requestId, candidates);
        }
        return draft;
    }

    /** A new request cannot move the current execution cursor. */
    pending(requestId: string): Draft {
        return this.inputs.get(requestId)?.at(-1) ?? this.create(requestId);
    }

    /** A repeated local ID is a new attempt, not an edit of an earlier run. */
    input(item: OutboxItem): Draft {
        const draft = this.inputs.get(item.requestId)?.findLast((candidate) =>
            candidate.kind === 'prelude' && !candidate.status && !candidate.localInput)
            ?? this.create(item.requestId);
        draft.localInput = item;
        draft.workerId = item.admittedWorker ?? '';
        return draft;
    }

    private unbound(requestId: string, envelope: WorkerEnvelope): Draft | undefined {
        const workerId = str(envelope.worker_id);
        return this.inputs.get(requestId)?.findLast((draft) =>
            draft.kind === 'prelude' && !draft.status
            && (!draft.workerId || draft.workerId === workerId)
            && (draft.localInput?.admittedSequence === undefined
                || (typeof envelope.sequence === 'number'
                    && envelope.sequence >= draft.localInput.admittedSequence)));
    }

    /** A known run is authoritative; a different run must not reuse its draft. */
    known(envelope: WorkerEnvelope): Draft | undefined {
        const worker = str(envelope.worker_id);
        const run = str(envelope.run_id);
        if (run) {
            const draft = this.byRun.get(this.identity(worker, run));
            if (draft) return draft;
        }
        const request = str(envelope.request_id);
        if (!request) return undefined;
        const draft = this.byRequest.get(this.identity(worker, request));
        return draft && (!run || !draft.runId || draft.runId === run) ? draft : undefined;
    }

    private bind(draft: Draft, envelope: WorkerEnvelope): void {
        draft.workerId ||= str(envelope.worker_id);
        draft.runId ||= str(envelope.run_id);
        draft.requestId ||= str(envelope.request_id);
        if (draft.runId) this.byRun.set(this.identity(draft.workerId, draft.runId), draft);
        if (draft.requestId) this.byRequest.set(this.identity(draft.workerId, draft.requestId), draft);
    }

    /** Select the identified run, creating it for a replay beginning mid-run. */
    execution(envelope: WorkerEnvelope): Draft {
        const request = str(envelope.request_id);
        let draft = this.known(envelope);
        // Request IDs may be reused after the admission window. Never reopen a
        // rejection; a fresh admission after completion also starts a new run.
        if (draft?.status === 'rejected'
            || (envelope.event === 'input_admitted' && draft?.status)) draft = undefined;
        if (!draft) {
            draft = this.unbound(request, envelope);
            if (!draft && !request && !str(envelope.run_id)
                && this.current?.workerId === str(envelope.worker_id)) draft = this.current;
            draft ??= this.create(request);
        }
        this.bind(draft, envelope);
        if (draft.kind !== 'run') {
            draft.kind = 'run';
            draft.index = ++this.runCount;
            draft.open = true;
            this.current = draft;
            this.loose = null;
        }
        return draft;
    }

    /** Keep even unidentifiable refusals visible without changing execution. */
    rejected(item: EventItem): Draft {
        const value = obj(item.envelope.data)?.request_id;
        const request = typeof value === 'string' ? value : '';
        const worker = str(item.envelope.worker_id);
        const draft = this.unbound(request, item.envelope) ?? this.create(request);
        // Do not overwrite execution lookup for an already admitted request
        // when an older worker rejects a duplicate carrying that same ID.
        draft.workerId = worker;
        draft.status = 'rejected';
        draft.open = false;
        return draft;
    }

    /** Bookkeeping may refer to an already completed run; it cannot open one. */
    bookkeeping(envelope?: WorkerEnvelope): Draft {
        if (envelope) {
            const known = this.known(envelope);
            if (known) return known;
            const worker = str(envelope.worker_id);
            if (this.current && (!worker || this.current.workerId === worker)
                && !str(envelope.run_id) && !str(envelope.request_id)) return this.current;
        } else if (this.current) {
            return this.current;
        }
        this.loose ??= this.create();
        return this.loose;
    }

    /** Settling one run must not close another run or promote a queued input. */
    finished(draft: Draft): void {
        draft.open = false;
        if (this.current === draft) {
            this.current = null;
            this.loose = null;
        }
    }

    /**
     * Return executed rounds in worker admission order, not outbox creation
     * order. A local pending input can precede an earlier admission from another
     * panel. Keep non-run slots in place, but fill run slots by their execution
     * index so history matching and latest-run selection share the same order.
     * A replay starting mid-run uses its first retained execution event.
     */
    ordered(): Draft[] {
        const runs = this.drafts.filter((draft) => draft.kind === 'run')
            .sort((left, right) => left.index - right.index);
        let nextRun = 0;
        return this.drafts.map((draft) => (
            draft.kind === 'run' ? runs[nextRun++]! : draft
        ));
    }
}

/** Retention must not transfer a disclosure or spinner to another execution. */
function presentationKey(draft: Draft): string {
    if (draft.localInput) return `input-${draft.localInput.id}`;
    if (draft.kind === 'run') {
        // Admission distinguishes reused execution IDs. Older uncorrelated
        // output needs its first retained event instead of one shared null key.
        const admission = draft.admitted?.envelope.sequence;
        const boundary = typeof admission === 'number' && Number.isSafeInteger(admission)
            ? admission : !draft.runId && !draft.requestId ? draft.sourceKeys[0] ?? draft.key : null;
        return JSON.stringify(['run', draft.workerId, draft.runId, draft.requestId, boundary]);
    }
    return draft.notes[0]?.id ?? draft.problems[0]?.key ?? draft.protocol[0]?.id ?? draft.key;
}

/** Build transcript rounds, returning executed runs in admission order. */
export function buildRounds(
    items: readonly TranscriptItem[],
    confirmations: ReadonlyMap<string, ConfirmationPrompt>,
    requests: ReadonlyMap<string, RequestRecord> = new Map(),
    derivations?: RoundDerivations,
): Round[] {
    // Older workers left admission data empty. Their request records can help
    // while retained, but newer replayable admission events take precedence.
    const continuationIds = new Set<string>();
    const compactIds = new Set<string>();
    for (const request of requests.values()) {
        if (request.operation === 'continue') continuationIds.add(request.request_id);
        if (request.operation === 'compact') compactIds.add(request.request_id);
    }
    for (const item of items) {
        if (item.kind === 'outbox' && item.operation === 'continue') {
            continuationIds.add(item.requestId);
        } else if (item.kind === 'outbox' && item.operation === 'compact') {
            compactIds.add(item.requestId);
        } else if (item.kind === 'request' && item.request.operation === 'continue') {
            continuationIds.add(item.request.request_id);
        } else if (item.kind === 'request' && item.request.operation === 'compact') {
            compactIds.add(item.request.request_id);
        }
    }
    const byId = new Map<string, ConfirmationPrompt>();
    const byName = new Map<string, ConfirmationPrompt>();
    const prompts: Prompts = { byId, byName };
    for (const prompt of confirmations.values()) {
        if (prompt.settled_at !== null) continue;
        if (prompt.call?.id) byId.set(prompt.call.id, prompt);
        if (prompt.call?.name) byName.set(prompt.call.name, prompt);
    }

    const groups = new RoundGrouping();
    const steering = new Map<string, OutboxItem>();
    const committedBatches = new Set<string>();

    for (const item of items) {
        if (item.kind === 'outbox') {
            if (item.steer) {
                if (item.steer.status === 'committed') {
                    steering.set(item.requestId, item);
                } else {
                    const run = groups.bookkeeping();
                    run.sourceKeys.push(sourceKey(item));
                    run.timeline.push({ kind: 'steer', key: item.id, items: [item] });
                }
                continue;
            }
            const pending = groups.input(item);
            pending.sourceKeys.push(sourceKey(item));
            if (item.operation === 'continue') pending.continued = true;
            else if (item.operation === 'compact') pending.compacting = true;
            else pending.input = item;
            continue;
        }

        if (item.kind === 'note') {
            const draft = groups.bookkeeping();
            draft.sourceKeys.push(sourceKey(item));
            draft.notes.push(item);
            draft.timeline.push({ kind: 'note', key: item.id });
            continue;
        }

        if (item.kind === 'request') {
            const pending = groups.pending(item.request.request_id);
            pending.sourceKeys.push(sourceKey(item));
            pending.requests.push(item);
            if (item.request.operation === 'continue') pending.continued = true;
            if (item.request.operation === 'compact') pending.compacting = true;
            continue;
        }

        const { envelope } = item;
        const name = str(envelope.event);

        if (name === 'steer') {
            const data = obj(envelope.data);
            if (data?.status !== 'committed' || !Array.isArray(data.request_ids)
                || !data.request_ids.length || !data.request_ids.every(id => typeof id === 'string')) continue;
            const batch = JSON.stringify([envelope.worker_id, envelope.run_id, data.request_ids[0]]);
            if (committedBatches.has(batch)) continue;
            committedBatches.add(batch);
            const run = groups.execution(envelope);
            track(run, item);
            run.protocol.push(item);
            const messages = data.request_ids.flatMap(id => {
                const message = steering.get(id);
                return message?.steer?.run === envelope.run_id && message.steer.worker === envelope.worker_id
                    ? [message] : [];
            });
            run.timeline.push({ kind: 'steer', key: item.id, items: messages, requestIds: data.request_ids,
                source: { worker_id: envelope.worker_id, run_id: envelope.run_id,
                    request_id: data.request_ids[0]! } });
            continue;
        }

        if (name === 'input_admitted') {
            const run = groups.execution(envelope);
            const operation = str(obj(envelope.data)?.operation);
            if (operation === 'compact') {
                run.compacting = true;
            } else if (operation === 'continue'
                || (!operation && continuationIds.has(envelope.request_id))) {
                run.continued = true;
            } else if (run.input === null) {
                run.admitted = item;
            }
            run.open = true;
            track(run, item);
            run.protocol.push(item);
            run.timeline.push({ kind: 'protocol', key: item.id });
            continue;
        }

        if (name === 'compact_finished') {
            const result = parseCompactResult(envelope.data);
            if (result) {
                const run = groups.execution(envelope);
                if (result.origin === 'automatic') {
                    // The paired host tool card owns progress; this event only
                    // invalidates history and must not turn the run into compact.
                    track(run, item);
                    continue;
                }
                run.compacting = true;
                run.compactResult = result;
                track(run, item);
                run.timeline.push({ kind: 'compact', key: item.id });
                continue;
            }
        }

        if (name === 'run_started') {
            // Follows its admission inside the same turn, so this continues the
            // run in hand rather than opening another.
            const run = groups.execution(envelope);
            run.open = true;
            track(run, item);
            run.protocol.push(item);
            run.timeline.push({ kind: 'protocol', key: item.id });
            continue;
        }

        if (name === 'run_finished') {
            const summary = obj(envelope.data) ?? {};
            const run = groups.execution(envelope);
            run.pendingCallBatch = null;
            run.status = str(summary.status) || 'finished';
            if (run.status === 'failed') {
                const classification = obj(summary.failure);
                const failure = classification ?? {};
                const resolved: RunFailure = {
                    stage: failure.stage === 'model_request' ? 'model_request' : 'other',
                    ...(failure.operation === 'compact' || failure.operation === 'auto_compact'
                        ? { operation: failure.operation } : {}),
                    canContinue: failure.can_continue === true,
                    error: str(summary.error),
                };
                run.failure = absorbDiagnostics(run, resolved, classification !== null);
            }
            run.exchanges = typeof summary.exchanges === 'number' ? summary.exchanges : null;
            track(run, item);
            run.protocol.push(item);
            run.timeline.push({ kind: 'protocol', key: item.id });
            run.open = false;
            // A call the run never answered is not still running: the turn is
            // over and no result was reported for it. Saying so is the whole
            // difference between "waiting" and "we were never told".
            run.calls = run.calls.map((call) => (call.result
                ? call
                : { ...call, status: statusOf(null, call.prompt, true) }));
            groups.finished(run);
            continue;
        }

        if (PROTOCOL_EVENTS.has(name)) {
            const draft = name === 'input_committed'
                ? groups.execution(envelope) : groups.bookkeeping(envelope);
            track(draft, item);
            draft.protocol.push(item);
            draft.timeline.push({ kind: 'protocol', key: item.id });
            continue;
        }

        if (name === 'model_response') {
            const run = groups.execution(envelope);
            track(run, item);
            const message = obj(envelope.data) ?? {};
            const cost = costLine(message.cost);
            const callIds = addCalls(run, prompts, invokesOf(envelope), item);
            for (const key of callIds) run.claimedCalls.add(key);
            run.latestModelCalls = new Set(callIds);
            run.pendingCallBatch = callIds;
            run.assistant.push({
                key: item.id,
                envelope,
                text: partsText(message.content),
                reasoning: contentText(message.reasoning),
                cost: cost.text,
                tokens: cost.total,
                clock: clockOf(envelope),
                callIds,
            });
            if (cost.total !== null) run.tokens = (run.tokens ?? 0) + cost.total;
            run.timeline.push({ kind: 'assistant', key: item.id });
            const omitted = omittedToolItems(message.invokes);
            if (omitted > 0) {
                run.timeline.push({ kind: 'tool_omission', key: `${item.id}-omitted-calls`, count: omitted, category: 'calls' });
            }
            continue;
        }

        if (name === 'tool_calls') {
            const run = groups.execution(envelope);
            track(run, item);
            const views = batchOf(envelope);
            const keys = addCalls(run, prompts, views, item,
                pairedCallKeys(run, views, omittedToolItems(envelope.data)));
            for (const key of keys) {
                // A card the model response already claims is drawn with it, in
                // the response's place rather than the batch's.
                if (!run.claimedCalls.has(key)) run.timeline.push({ kind: 'calls', key });
            }
            const omitted = omittedToolItems(envelope.data);
            const model = run.assistant.at(-1);
            // The committed response and following batch describe the same
            // proposals. Do not double-count their identical display omission.
            const paired = model !== undefined && keys.length === model.callIds.length
                && keys.every(key => run.latestModelCalls.has(key))
                && omittedToolItems(obj(model.envelope.data)?.invokes) === omitted;
            if (omitted > 0 && !paired) {
                run.timeline.push({ kind: 'tool_omission', key: `${item.id}-omitted-calls`, count: omitted, category: 'calls' });
            }
            continue;
        }

        if (name === 'tool_results') {
            const run = groups.execution(envelope);
            run.pendingCallBatch = null;
            track(run, item);
            for (const result of derivations?.resultsOf(envelope) ?? resultsOf(envelope)) {
                const at = matchCall(run, result);
                if (at === null) {
                    // A result whose proposal is not in this transcript: a
                    // replay can begin mid-turn. Shown rather than dropped.
                    const output = derivations?.outputOf(result) ?? parseToolOutput(result.text);
                    const key = `orphan-${item.id}-${run.calls.length}`;
                    run.timeline.push({ kind: 'calls', key });
                    appendCall(run, {
                        key,
                        id: result.id,
                        name: result.name,
                        args: undefined,
                        security: result.security,
                        scheduling: '',
                        status: statusOf(result, null, true),
                        result,
                        unmatched: true,
                        output,
                        prompt: null,
                        reportedMs: output.kind === 'document'
                            ? output.document.reportedMs
                            : null,
                        elapsedMs: null,
                    });
                    continue;
                }
                const call = run.calls[at]!;
                run.calls[at] = settle(run, call, result, envelope, derivations);
                run.settled.add(call.key);
                if (!call.id) {
                    const slots = run.legacyByName.get(call.name)!;
                    slots.delete(at);
                    if (slots.size === 0) run.legacyByName.delete(call.name);
                }
            }
            const omitted = omittedToolItems(envelope.data);
            if (omitted > 0) {
                run.timeline.push({ kind: 'tool_omission', key: `${item.id}-omitted-results`, count: omitted, category: 'results' });
            }
            continue;
        }

        if (PROBLEM_EVENTS.has(name)) {
            const rejection = obj(envelope.data);
            const rejectedRequestId = rejection?.request_id;
            const queueFull = name === 'input_rejected' && rejection?.code === 'payload_queue_full';
            const run = name === 'input_rejected'
                ? groups.rejected(item) : groups.bookkeeping(envelope);
            if (name === 'input_rejected' && (rejection?.operation === 'compact'
                || (typeof rejectedRequestId === 'string' && compactIds.has(rejectedRequestId)))) {
                run.compacting = true;
            }
            if (name === 'input_rejected' && run.compacting) {
                run.status = 'rejected';
                run.open = false;
            }
            track(run, item);
            const data = obj(envelope.data) ?? {};
            const primary = obj(data.primary_outcome);

            // The worker's terminal storage failure deliberately replaces
            // run_finished. Treat it as the end of the run, not as another
            // diagnostic that leaves the activity indicator spinning.
            if (name === 'error' && (data.durable === false || primary !== null)) {
                const operation = primary?.operation === 'compact'
                    || primary?.operation === 'auto_compact' ? primary.operation : undefined;
                const detail = [
                    str(primary?.error),
                    str(data.message),
                    str(data.storage_error) ? `storage error: ${str(data.storage_error)}` : '',
                ].filter((part, index, all) => part.length > 0 && all.indexOf(part) === index);
                run.status = str(primary?.status) || 'failed';
                run.pendingCallBatch = null;
                run.failure = {
                    stage: 'other',
                    canContinue: false,
                    error: detail.join('\n'),
                    terminal: true,
                    ...(operation ? { operation } : {}),
                };
                run.open = false;
                run.calls = run.calls.map((call) => (call.result
                    ? call
                    : { ...call, status: statusOf(null, call.prompt, true) }));
                run.protocol.push(item);
                run.timeline.push({ kind: 'protocol', key: item.id });
                groups.finished(run);
                continue;
            }

            run.problems.push({
                key: item.id,
                label: name === 'input_rejected'
                    ? queueFull ? 'Input queue full' : 'input rejected'
                    : name === 'error' ? 'worker diagnostic' : 'archive cleanup diagnostic',
                text: str(data.message) || 'the worker reported a problem',
                tone: 'warn',
                source: name === 'input_rejected' ? 'input_rejected'
                    : name === 'error' ? 'error' : 'export_error',
            });
            run.timeline.push({ kind: 'problem', key: item.id });
            continue;
        }

        // An event name this build has never heard of: core is allowed to add
        // them, and a panel that dropped one would lose part of the turn.
        const run = groups.execution(envelope);
        track(run, item);
        run.problems.push({
            key: item.id,
            label: name || '(unnamed event)',
            text: 'this panel has no renderer for that event yet',
            tone: 'warn',
            source: 'unknown',
        });
        run.timeline.push({ kind: 'problem', key: item.id });
    }

    return groups.ordered().filter((draft) => draft.input !== null
        || draft.admitted !== null || draft.continued || draft.compacting
        || draft.assistant.length > 0 || draft.calls.length > 0
        || draft.protocol.length > 0 || draft.problems.length > 0
        || draft.notes.length > 0 || draft.requests.length > 0 || draft.timeline.some(entry => entry.kind === 'steer')
    ).map((draft) => ({
        key: presentationKey(draft),
        sourceKeys: draft.sourceKeys,
        index: draft.index,
        kind: draft.kind,
        input: draft.input,
        admitted: draft.admitted,
        continued: draft.continued,
        compacting: draft.compacting,
        compactResult: draft.compactResult,
        assistant: draft.assistant,
        calls: draft.calls,
        problems: draft.problems,
        timeline: draft.timeline,
        protocol: draft.protocol,
        notes: draft.notes,
        requests: draft.requests,
        status: draft.status,
        failure: draft.failure,
        exchanges: draft.exchanges,
        tokens: draft.tokens,
        wallMs: draft.firstAt !== null && draft.lastAt !== null
            ? draft.lastAt - draft.firstAt
            : null,
        // A run with no `run_finished` may still be going, or the worker may
        // have died. Both look the same from here, so neither is claimed.
        open: draft.open,
        clock: draft.clock,
    }));
}
