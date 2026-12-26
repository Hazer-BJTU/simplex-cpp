/**
 * @file the conversation.
 *
 * The old panel appended one card per event to a growing list, at one visual
 * weight, and never removed anything. This renders the same transcript through
 * the two decisions that were missing:
 *
 * - **A turn is a unit.** `rounds.ts` decides what belongs to what, and this
 *   draws the result: the operator's message, the model's replies with the
 *   tools they asked for, and the machinery folded away.
 * - **Only the recent turns are open.** A long session collapses its earlier
 *   rounds to a one-line summary that can be opened, which is what keeps a
 *   thousand events readable without a virtual list and without the DOM growing
 *   without bound (defect D22).
 *
 * Scrolling follows the end only when the reader is already there (defect D24),
 * which the previous stage established and this one keeps.
 */
import {
    memo,
    useCallback,
    useEffect,
    useLayoutEffect,
    useMemo,
    useRef,
    useState,
    type ReactNode,
} from 'react';
import type {
    ContentPart,
    ConfirmationPrompt,
    HistoryTurn,
    RequestRecord,
} from '../../../ui/index.ts';
import { profile, profileCount } from '../lib/profile.ts';
import { usePanel, useVisiblePanel, type PanelStore } from '../state/usePanel.ts';
import type { NoteItem, OutboxItem, TranscriptItem } from '../state/view.ts';
import { useTranscriptScroll } from './useTranscriptScroll.ts';
import { createRoundProjection } from './roundProjection.ts';
import { reconcileHistory } from './history-rounds.ts';
import { parseCompactResult } from '../state/compact.ts';
import { EmptyState, LoadingLines } from '../ui/States.tsx';
import { Button } from '../ui/Button.tsx';
import { Glyph, type GlyphName } from '../ui/icons.tsx';
import { Tooltip } from '../ui/overlays.tsx';
import { Reasoning } from './Reasoning.tsx';
import { AnswerAccess } from './AnswerPages.tsx';
import { Markdown } from './Markdown.tsx';
import { ToolCard } from './ToolCard.tsx';
import { ErrorNotice } from './ErrorNotice.tsx';
import { contentText, formatDuration } from './content.ts';
import { useClient } from './ClientContext.tsx';
import {
    type AssistantBlock,
    type Problem,
    type Round,
    type RunFailure,
    type TimelineEntry,
    type ToolCall,
} from './rounds.ts';

/** How many of the most recent turns stay open. */
const OPEN_ROUNDS = 3;

/** Length at which an operator's own message is folded. */
const LONG_MESSAGE_CHARS = 600;

/** Budget boundaries and unknown future outcomes do not imply an error. */
const RUN_OUTCOMES = new Map<string, { icon: GlyphName; label: string }>([
    ['completed', { icon: 'ok', label: 'Completed' }],
    ['cancelled', { icon: 'cancel', label: 'Cancelled' }],
    ['exchange_limit', { icon: 'info', label: 'Exchange limit reached' }],
    ['failed', { icon: 'error', label: 'Failed' }],
]);

/** The short label a folded turn can show without changing its weight. */
function failureLabel(failure: RunFailure): string {
    if (failure.terminal) return 'worker stopped';
    if (failure.operation === 'auto_compact') return 'auto compact stopped';
    if (failure.operation === 'compact') return 'compact failed';
    return 'failed';
}

const EMPTY_HISTORY: readonly HistoryTurn[] = [];
const EMPTY_ITEMS: readonly TranscriptItem[] = [];
const EMPTY_PROMPTS: ReadonlyMap<string, ConfirmationPrompt> = new Map();
const EMPTY_REQUESTS: ReadonlyMap<string, RequestRecord> = new Map();

/**
 * Describe the last visible phase of an active run. The worker sends complete
 * model responses rather than token chunks, so this is an activity cue, not a
 * claim that text is streaming or that thinking and generation are separable.
 */
function activityLabel(items: readonly TranscriptItem[]): string {
    for (let index = items.length - 1; index >= 0; index -= 1) {
        const item = items[index];
        if (item?.kind !== 'event') continue;
        switch (item.envelope.event) {
            case 'input_admitted':
                return 'Starting run';
            case 'tool_calls':
                return 'Running tools';
            case 'model_response':
                return 'Processing response';
            case 'run_started':
            case 'input_committed':
            case 'tool_results':
            case 'persisted':
                return 'Waiting for model response';
            default:
                break;
        }
    }
    return 'Working on this run';
}

/** A quiet, accessible activity cue at the end of the live conversation. */
function RunActivity({ label }: { label: string }) {
    return (
        <Tooltip label={label}>
            <div
                data-testid="run-activity"
                role="status"
                aria-live="polite"
                className="flex w-fit animate-fade items-center gap-3 py-3 text-sm text-ink-muted"
                tabIndex={0}
            >
                <span aria-hidden="true" className="run-activity-wave">
                    <span />
                    <span />
                    <span />
                    <span />
                    <span />
                </span>
                <span className="sr-only">{label}</span>
            </div>
        </Tooltip>
    );
}

/**
 * One line of the conversation: a reply, a tool card, a note. It rises by the
 * single number `--line-enter-rise` and fades in, which is the only entrance
 * the transcript has: the round above it does not animate, so a new turn and
 * the replies that follow it arrive with the same weight.
 */
function Line({ children }: { children: ReactNode }) {
    return <div data-testid="conversation-line" className="conversation-line">{children}</div>;
}

/** A note the panel itself added: a replay gap, a restart, a warning. */
function NoteLine({ item }: { item: NoteItem }) {
    const tone = item.tone === 'error'
        ? 'border-danger-line bg-danger-soft text-danger'
        : item.tone === 'warn'
            ? 'border-warn-line bg-warn-soft text-warn'
            : 'border-line bg-sunken text-ink-muted';
    return (
        <div data-testid="transcript-note" className={`rounded border px-2 py-1 text-xs ${tone}`}>
            {item.text}
        </div>
    );
}

/** A nonterminal worker or panel diagnostic, deliberately quieter than a failure. */
function ProblemLine({ problem }: { problem: Problem }) {
    const emphasized = problem.source === 'input_rejected';
    return (
        <div data-testid="transcript-problem" data-source={problem.source}
            className={`rounded border-l-2 border-warn-line px-2 py-1 text-warn
                ${emphasized ? 'bg-warn-soft' : 'bg-sunken'}`}>
            <p className="text-xs font-medium">{problem.label}</p>
            <p className="whitespace-pre-wrap break-words [overflow-wrap:anywhere] text-xs">
                {problem.text}
            </p>
        </div>
    );
}

/** Visible run failure; raw provider diagnostics stay available on demand. */
function RunFailureNotice({ failure, actionable, compacting, sessionId, latest }: {
    failure: RunFailure;
    actionable: boolean;
    compacting: boolean;
    sessionId: string;
    /** Only the latest failure is an alert and offers a recovery action. */
    latest: boolean;
}) {
    const client = useClient();
    const pending = usePanel(state => state.pendingExecutions.has(sessionId)
        || state.connection.state !== 'open' || Boolean(state.views.get(sessionId)?.runActive));
    const model = failure.stage === 'model_request';
    const automatic = failure.operation === 'auto_compact';
    const compaction = compacting || failure.operation === 'compact';
    let title = 'Run failed';
    let guidance = 'Inspect the error and worker state before trying again.';
    if (failure.terminal) {
        title = 'Worker stopped after a storage failure';
        guidance = 'The worker stopped instead of finishing this run. The last state may not be'
            + ' saved; refresh the conversation and inspect the worker log before retrying.';
    } else if (automatic) {
        title = 'Automatic context compaction stopped';
        guidance = 'Automatic context compaction stopped. Inspect the error and configured limits'
            + ' before continuing the task.';
    } else if (compaction) {
        title = 'Context compaction failed';
        guidance = 'Context compaction did not finish. Inspect the error and refresh the worker'
            + ' state before trying Compact context again.';
    } else if (model) {
        title = 'Model request failed';
        if (actionable) {
            guidance = 'The worker kept the conversation state. Continue this run to retry.';
        }
    }
    if (!failure.terminal && !automatic && !compaction && !actionable && failure.canContinue) {
        guidance = 'The worker reported that this run could be continued when it settled.';
        if (!model) guidance += ' Inspect the error details.';
    }

    const meta = [
        failure.terminal ? 'worker stopped' : model ? 'model request' : 'run',
        failure.operation?.replace('_', ' ') ?? '',
        failure.canContinue ? 'can continue' : '',
    ].filter(Boolean).join(' · ');
    const details = [
        failure.error,
        ...(failure.diagnostics ?? []).map((text) => `worker diagnostic: ${text}`),
    ].filter((text) => text.trim().length > 0).join('\n\n');
    const actions = actionable || latest ? (
        <>
            {actionable && (
                <Button variant="secondary" size="sm" disabled={pending}
                    onClick={() => { client.sendInput(sessionId, [], 'continue'); }}>
                    Continue run
                </Button>
            )}
            {latest && (
                <Button variant="secondary" size="sm"
                    onClick={() => { client.refreshConversation(sessionId); }}>
                    Refresh conversation
                </Button>
            )}
        </>
    ) : undefined;

    return (
        <ErrorNotice
            tone="danger"
            title={title}
            message={guidance}
            meta={meta}
            details={details}
            actions={actions}
            role={latest ? 'alert' : undefined}
            testId="run-failure"
        />
    );
}

/** The text a user message shows: the draft with unexpanded references, or the wire parts. */
function messageText(item: OutboxItem, separator = '\n\n'): string {
    if (item.display === undefined) {
        return item.parts.map((part: ContentPart) => part.raw).join(separator);
    }
    const references = item.parts
        .filter((part) => part.type === 'external_ref')
        .map((part) => part.raw);
    return [item.display, ...references].join(separator);
}

/** What the operator sent. */
function UserMessage({ item }: { item: OutboxItem }) {
    const [open, setOpen] = useState(false);
    const [sentOpen, setSentOpen] = useState(false);
    const sentText = item.parts.map((part: ContentPart) => part.raw).join('\n\n');
    // `parts` is the wire form, where skill references are expanded. When the
    // operator used a skill, `display` keeps their own draft readable instead;
    // external references remain visible in both forms.
    const text = messageText(item);
    const long = text.length > LONG_MESSAGE_CHARS;
    const shown = long && !open ? `${text.slice(0, LONG_MESSAGE_CHARS)}…` : text;
    return (
        <article
            data-testid="outbox-item"
            data-state={item.state}
            className="ml-auto w-fit max-w-full sm:max-w-[80%] rounded-lg bg-subtle px-4 py-3 text-ink"
        >
            <p data-testid="outbox-text"
                className="whitespace-pre-wrap break-words [overflow-wrap:anywhere] text-sm">{shown}</p>
            {long && (
                <button
                    type="button"
                    className="mt-1 text-xs text-ink-faint hover:text-ink-faint"
                    onClick={() => setOpen((value) => !value)}
                >
                    {open ? 'show less' : `show all ${text.length} characters`}
                </button>
            )}
            {item.display !== undefined && (
                <details className="mt-2 text-xs" data-testid="sent-text-disclosure"
                    onToggle={(event) => setSentOpen(event.currentTarget.open)}>
                    <summary className="cursor-pointer text-ink-faint hover:text-ink-muted">
                        show the text sent to the worker
                    </summary>
                    {/* Mount the full payload only while the disclosure is open:
                        a max-size expansion would otherwise keep ~256 KiB of
                        text in the DOM for every skill message. */}
                    {sentOpen && (
                        <pre data-testid="sent-text"
                            className="mt-1 max-h-60 overflow-auto whitespace-pre-wrap break-words
                                [overflow-wrap:anywhere] rounded border border-line bg-surface p-2 text-xs
                                text-ink-muted">{sentText}</pre>
                    )}
                </details>
            )}
            {item.state !== 'admitted' && (
                <p className="mt-1 text-xs text-ink-faint">
                    {item.steer ? item.steer.message ?? (item.steer.status === 'pending'
                        ? 'Waiting for the current step to finish' : item.steer.status === 'unknown'
                            ? 'Delivery unconfirmed. Check conversation history.' : 'Sending…')
                        : item.state === 'rejected' ? 'rejected by the worker — not executed'
                        : 'sent, not yet admitted'}
                </p>
            )}
        </article>
    );
}

/** The placeholder for an input the worker carried but does not report. */
function AdmittedPlaceholder() {
    return (
        <p
            data-testid="admitted-placeholder"
            className="rounded border border-dashed border-line-strong px-2 py-1 text-xs
                italic text-ink-muted"
        >
            user input — the worker protocol reports that an input was admitted, not what it said
        </p>
    );
}

/** The worker can already have inserted a blank line between steering messages. */
function historyInput(turn: HistoryTurn): string {
    return turn.user.map(contentText).filter(part => part.trim()).join('\n\n');
}

function InputOmissions({ turn }: { turn: HistoryTurn }) {
    const count = turn.omitted_user_parts;
    return count ? <p className="mt-1 text-xs text-warn">
        History omitted {count} input {count === 1 ? 'part' : 'parts'}.
    </p> : null;
}

/** Recover the user's text for a detailed run replayed from hub events. */
function RestoredUserMessage({ turn }: { turn: HistoryTurn }) {
    if (turn.internal_input) return null;
    const text = historyInput(turn);
    return (
        <article data-testid="restored-user-message" className="ml-auto w-fit max-w-full
            rounded-lg bg-subtle px-4 py-3 text-ink">
            <p className="whitespace-pre-wrap break-words [overflow-wrap:anywhere] text-sm">
                {text || '(empty input)'}
            </p>
            <InputOmissions turn={turn} />
        </article>
    );
}

/** Older workers may return only the first few parts of a shared batch. */
function SteeringMessage({ entry }: { entry: Extract<TimelineEntry, { kind: 'steer' }> }) {
    const { historical: turn, items, requestIds } = entry;
    const local = items.length ? <div className="space-y-2">{items.map(item =>
        <UserMessage key={item.id} item={item} />)}</div> : null;
    if (!turn) return local ?? <p className="text-xs text-ink-muted">Additional user input received.</p>;
    if (!requestIds || !local) return <RestoredUserMessage turn={turn} />;
    if (items.length === requestIds.length) return local;
    if (!turn.omitted_user_parts && !turn.user.some(part => part.truncated || part.omitted)) {
        return <RestoredUserMessage turn={turn} />;
    }
    // Exactly one part per submission plus the worker's separators gives
    // each request ID a known position, including repeated identical text.
    if (turn.user.length + (turn.omitted_user_parts ?? 0) === requestIds.length * 2 - 1) {
        const own = new Map(items.map(item => [item.requestId, item.parts]));
        const user = requestIds.flatMap((id, index) => own.get(id) ?? turn.user.slice(index * 2, index * 2 + 1));
        return <RestoredUserMessage turn={{ ...turn, user }} />;
    }
    // Multipart submissions cannot be aligned from a partial preview alone.
    return <>{local}<details className="mt-1 text-xs text-ink-muted">
        <summary>Incomplete history from all panels</summary>
        <RestoredUserMessage turn={turn} />
    </details></>;
}

/** Compact history projection; tool arguments and results never enter it. */
const HistoryRound = memo(function HistoryRound({ turn, open, onToggle, inputLinked = false }: {
    turn: HistoryTurn; open: boolean; onToggle: (index: number, expanded: boolean) => void;
    inputLinked?: boolean;
}) {
    const user = historyInput(turn);
    const calls = turn.steps.reduce((count, step) => count + step.tool_calls, 0);
    return (
        <section data-testid="history-turn" className="min-w-0 space-y-4 py-3">
            <Line><button type="button" onClick={() => onToggle(turn.index, open)}
                aria-expanded={open}
                className="w-full min-w-0 break-words [overflow-wrap:anywhere] text-left
                    text-xs text-ink-muted hover:text-ink">
                turn {turn.index + 1} · {inputLinked ? 'additional restored responses'
                    : user.slice(0, 100) || (turn.internal_input ? 'continued from memory' : '(empty input)')}
                {user.length > 100 ? '…' : ''}
            </button></Line>
            {open && <div className="min-w-0 space-y-3">
                {!turn.internal_input && !inputLinked && <Line>
                    <div className="ml-auto w-fit max-w-full rounded-lg bg-subtle px-4 py-3 text-ink">
                        <p className="whitespace-pre-wrap break-words [overflow-wrap:anywhere] text-sm">
                            {user || '(empty input)'}
                        </p>
                        <InputOmissions turn={turn} />
                    </div>
                </Line>}
                {turn.steps.map((step) => {
                    const answer = step.content.map(contentText).filter(Boolean).join('\n\n');
                    return (
                        <Line key={step.index}><div className="min-w-0 space-y-1">
                            {step.reasoning?.raw && (
                                <Reasoning text={step.reasoning.raw} truncated={step.reasoning.truncated === true}
                                    {...(step.reasoning.bytes === undefined ? {} : { bytes: step.reasoning.bytes })} />
                            )}
                            {answer && <div className="min-w-0 break-words [overflow-wrap:anywhere] text-sm">
                                <Markdown>{answer}</Markdown>
                            </div>}
                            <AnswerAccess source={step.answer_source} shortened={(step.omitted_parts ?? 0) > 0
                                || step.content.some(part => part.truncated === true)} />
                            {(step.omitted_parts ?? 0) > 0 && <p className="text-xs text-ink-muted">
                                {step.omitted_parts} response parts omitted
                            </p>}
                            {step.tool_calls > 0 && <p className="text-xs text-ink-muted">
                                {step.tool_calls} tool call{step.tool_calls === 1 ? '' : 's'}
                            </p>}
                        </div></Line>
                    );
                })}
                {turn.omitted_steps > 0 && <p className="text-xs text-ink-muted">
                    loading {turn.omitted_steps} more model steps…
                </p>}
                {(turn.omitted_user_parts ?? 0) > 0 && <p className="text-xs text-ink-muted">
                    {turn.omitted_user_parts} input part{turn.omitted_user_parts === 1 ? '' : 's'} omitted
                </p>}
                {calls > 0 && <p className="text-xs text-ink-muted">
                    {calls} tool call{calls === 1 ? '' : 's'} in this turn
                </p>}
            </div>}
        </section>
    );
});

/** One model response: reasoning, Markdown, and its proposed calls. */
function AssistantMessage({ block, calls }: {
    block: AssistantBlock;
    calls: ReadonlyMap<string, ToolCall>;
}) {
    const reasoning = block.historyStep?.reasoning
        ?? (block.envelope.data as { reasoning?: ContentPart })?.reasoning;
    const proposed = block.callIds
        .map((key) => calls.get(key))
        .filter((call): call is ToolCall => call !== undefined);
    const display = block.envelope.data as {
        answer_source?: unknown;
        content?: ContentPart[];
        omitted_parts?: number;
        display_omitted?: boolean;
    } | null;
    const omitted = display?.display_omitted === true;

    return (
        <article data-testid="assistant-message" className="min-w-0 space-y-4">
            <p className="flex items-baseline gap-2 text-xs text-ink-faint">
                <span className="font-medium text-ink-muted">assistant</span>
                {block.clock && <span>{block.clock}</span>}
            </p>

            {block.reasoning && (
                <Reasoning text={reasoning?.raw ?? block.reasoning}
                    truncated={reasoning?.truncated === true}
                    {...(reasoning?.bytes === undefined ? {} : { bytes: reasoning.bytes })} />
            )}

            {block.text && <Markdown>{block.text}</Markdown>}
            {/* Missing prose is silence: an empty response keeps its header and calls only,
                so no placeholder line adds height where nothing was written. */}
            {!block.text && omitted && <p className="text-sm italic text-ink-faint">
                Response display omitted to fit the display budget.
            </p>}

            <AnswerAccess source={block.historyStep?.answer_source
                ?? display?.answer_source}
                shortened={omitted || Boolean(block.historyStep?.content.some(part => part.truncated === true))
                    || Boolean(display?.content?.some(part => part.truncated === true))
                    || (block.historyStep?.omitted_parts ?? Number(display?.omitted_parts ?? 0)) > 0} />

            {block.historyStep && block.historyStep.tool_calls > 0 && (
                <p className="text-xs text-ink-muted">
                    {block.historyStep.tool_calls} tool call{block.historyStep.tool_calls === 1 ? '' : 's'}
                    {' '}in the restored response
                </p>
            )}
            {(block.historyStep?.omitted_parts ?? 0) > 0 && (
                <p className="text-xs text-ink-muted">
                    {block.historyStep!.omitted_parts} response parts omitted
                </p>
            )}

            {proposed.length > 0 && (
                <div className="space-y-1">
                    {proposed.map((call) => <ToolCard key={call.key} call={call} />)}
                </div>
            )}
        </article>
    );
}

/** The one-line summary a folded turn shows. */
function RoundSummary({ round, historicalInput, expanded, onToggle }: {
    round: Round;
    historicalInput: HistoryTurn | null;
    expanded: boolean;
    onToggle: () => void;
}) {
    const outcome = RUN_OUTCOMES.get(round.status)
        ?? { icon: 'info' as const, label: `Run status: ${round.status}` };
    const parts: string[] = [];
    if (round.assistant.length > 0) {
        parts.push(`${round.assistant.length} repl${round.assistant.length === 1 ? 'y' : 'ies'}`);
    }
    if (round.calls.length > 0) {
        parts.push(`${round.calls.length} tool${round.calls.length === 1 ? '' : 's'}`);
    }
    if (round.wallMs !== null) parts.push(formatDuration(round.wallMs));

    const preview = round.compacting ? 'context compaction' : round.continued ? 'continued from worker state' : round.input
        ? messageText(round.input, ' ').slice(0, 80)
        : historicalInput && !round.continued
            ? historicalInput.user.map(contentText).filter(Boolean).join(' ').slice(0, 80)
            : round.admitted ? '(input replayed without its text)' : '';

    return (
        <button
            type="button"
            data-testid="round-summary"
            aria-expanded={expanded}
            onClick={onToggle}
            className={`flex w-full min-w-0 items-center gap-2 rounded py-2 text-left
                hover:bg-subtle ${round.failure ? 'text-danger' : 'text-ink-muted'}`}
        >
            {round.status && <span data-testid="round-status" title={outcome.label}>
                <Glyph name={outcome.icon} size="sm" />
                <span className="sr-only">{outcome.label}</span>
            </span>}
            <span className="text-xs text-ink-faint">{expanded ? '▾' : '▸'}</span>
            <span className="text-xs font-medium text-ink-muted">turn {round.index}</span>
            {preview && (
                <span className="truncate text-xs text-ink-muted">“{preview}”</span>
            )}
            {round.failure && (
                <span data-testid="round-failure-label"
                    className="shrink-0 text-xs font-medium text-danger">
                    {failureLabel(round.failure)}
                </span>
            )}
            <span className="flex-1" />
            <span className={`max-w-[45%] text-right text-xs ${round.failure ? 'text-danger' : 'text-ink-faint'}`}>
                {parts.join(' · ')}
            </span>
        </button>
    );
}

/** Everything in a round, in the order it happened. */
const RoundBody = memo(function RoundBody({ round, historicalInput, actionableFailure,
    sessionId, latestRun }: {
    round: Round;
    historicalInput: HistoryTurn | null;
    actionableFailure: boolean;
    sessionId: string;
    latestRun: boolean;
}) {
    profileCount('roundBody');
    const calls = useMemo(() => {
        const index = new Map<string, ToolCall>();
        for (const call of round.calls) index.set(call.key, call);
        return index;
    }, [round.calls]);

    const assistant = useMemo(() => {
        const index = new Map<string, AssistantBlock>();
        for (const block of round.assistant) index.set(block.key, block);
        return index;
    }, [round.assistant]);

    const problems = useMemo(() => {
        const index = new Map<string, Problem>();
        for (const problem of round.problems) index.set(problem.key, problem);
        return index;
    }, [round.problems]);


    const notes = useMemo(() => {
        const index = new Map<string, NoteItem>();
        for (const note of round.notes) index.set(note.id, note);
        return index;
    }, [round.notes]);

    return (
        <div className="min-w-0 space-y-4">
            {round.compacting && !round.compactResult && !round.failure && (
                <Line><p className="text-sm text-ink-muted">
                    {round.status === 'cancelled'
                        ? 'Context compaction cancelled. The original conversation remains available.'
                        : round.status === 'rejected'
                            ? 'Context compaction was rejected. See the worker’s reason below.'
                            : round.status
                                ? 'No saved summary was received. Refresh conversation to inspect the current state.'
                                : round.open ? 'Compacting conversation context…' : 'Context compaction requested.'}
                </p></Line>
            )}
            {round.input ? (
                <Line><UserMessage item={round.input} /></Line>
            ) : historicalInput && !round.continued ? (
                <Line><RestoredUserMessage turn={historicalInput} /></Line>
            ) : round.admitted ? (
                <Line><AdmittedPlaceholder /></Line>
            ) : null}

            {round.timeline.map((entry) => {
                let content: ReactNode = null;
                if (entry.kind === 'steer') {
                    content = <SteeringMessage entry={entry} />;
                } else if (entry.kind === 'compact') {
                    const result = round.compactResult;
                    content = result ? (
                        <section data-testid="compact-result"
                            className="min-w-0 space-y-2 rounded-lg border border-line bg-subtle p-3">
                            <p className="text-sm font-medium">Context compacted</p>
                            <p className="text-xs text-ink-muted">
                                {result.removed_turns} turns replaced by this saved summary.
                                Send a new message to keep working.
                            </p>
                            <Markdown>{result.summary}</Markdown>
                            {result.archive_cleanup_error && (
                                <p role="alert" className="break-words text-xs text-warn">
                                    Summary saved, but archive cleanup failed: {result.archive_cleanup_error}
                                </p>
                            )}
                            <details className="text-xs text-ink-muted">
                                <summary className="cursor-pointer">Archive storage</summary>
                                <p className="mt-1 break-all font-mono">{result.memory_file ?? `Session database · ${result.archive?.archive_id}`}</p>
                            </details>
                        </section>
                    ) : null;
                } else if (entry.kind === 'assistant') {
                    const block = assistant.get(entry.key);
                    content = block ? <AssistantMessage block={block} calls={calls} /> : null;
                } else if (entry.kind === 'calls') {
                    const call = calls.get(entry.key);
                    content = call ? <div className="space-y-1"><ToolCard call={call} /></div> : null;
                } else if (entry.kind === 'tool_omission') {
                    const category = entry.category === 'calls' ? 'call' : 'result';
                    content = <p data-testid="tool-omission" className="text-xs text-ink-muted">
                        {entry.count} tool {category} preview{entry.count === 1 ? '' : 's'} omitted from this display.
                    </p>;
                } else if (entry.kind === 'problem') {
                    const problem = problems.get(entry.key);
                    content = problem ? <ProblemLine problem={problem} /> : null;
                } else if (entry.kind === 'note') {
                    const note = notes.get(entry.key);
                    content = note ? <NoteLine item={note} /> : null;
                }
                // Retain protocol entries in rounds for replay correlation, not presentation.
                return content === null ? null : <Line key={entry.key}>{content}</Line>;
            })}

            {round.failure && (
                <Line><RunFailureNotice failure={round.failure} actionable={actionableFailure}
                    compacting={round.compacting} sessionId={sessionId} latest={latestRun} /></Line>
            )}
        </div>
    );
});

/** Control and lifecycle updates bypass coalesced output publication. */
const TRANSCRIPT_SCHEDULING = {
    urgent(next: PanelStore, previous: PanelStore): boolean {
        const id = next.selected;
        if (id !== previous.selected || next.connection !== previous.connection) return true;
        if (!id) return false;
        const session = next.sessions.get(id);
        const before = previous.sessions.get(id);
        if (session?.connected !== before?.connected
            || session?.identity.worker_id !== before?.identity.worker_id) return true;
        const view = next.views.get(id);
        const old = previous.views.get(id);
        if (view?.runActive !== old?.runActive || view?.confirmations !== old?.confirmations) return true;
        const last = view?.items.at(-1);
        if (last === old?.items.at(-1)) return false;
        return last?.kind !== 'event' || ['input_admitted', 'run_started', 'run_finished',
            'error', 'input_rejected', 'steer', 'compact_finished'].includes(last.envelope.event);
    },
};

export const Transcript = memo(function Transcript({ active = true }: { active?: boolean }) {
    const snapshot = useVisiblePanel(active, useCallback(state => {
        const selected = state.selected;
        const session = selected ? state.sessions.get(selected) : undefined;
        const view = selected ? state.views.get(selected) : undefined;
        return {
            selected, connected: session?.connected, workerId: session?.identity.worker_id,
            identityState: session?.identity.state, exists: !!view,
            items: view?.items, history: view?.history, confirmations: view?.confirmations,
            transcriptNotices: view?.transcriptNotices,
            requests: view?.requests, droppedItems: view?.droppedItems,
            runActive: view?.runActive, historyLoading: view?.historyLoading, historyTruncated: view?.historyTruncated,
            historySequence: view?.historySequence, historyWorker: view?.historyWorker,
            compact: view?.latestEvents.compact_finished,
        };
    }, []), TRANSCRIPT_SCHEDULING);
    const { selected, connected, workerId, identityState } = snapshot;
    const view = useMemo(() => snapshot.exists ? {
        ...snapshot, latestEvents: { compact_finished: snapshot.compact },
    } : undefined, [snapshot]);
    const session = useMemo(() => connected === undefined ? null : {
        connected, identity: { worker_id: workerId, state: identityState },
    }, [connected, workerId, identityState]);
    const items = view?.items ?? EMPTY_ITEMS;
    const history = view?.history ?? EMPTY_HISTORY;
    const confirmations = view?.confirmations ?? EMPTY_PROMPTS;
    const requests = view?.requests ?? EMPTY_REQUESTS;
    const dropped = view?.droppedItems ?? 0;
    const project = useMemo(() => createRoundProjection(), [selected]);
    const rounds = useMemo(
        () => profile('rounds', () => project(items, confirmations, requests)),
        [project, items, confirmations, requests],
    );
    // buildRounds orders executions by worker admission, even when a pending
    // local outbox was created before another panel's earlier input arrived.
    // History mapping, retry guidance, and folding all use this same order.
    const runs = useMemo(() => rounds.filter((round) => round.kind === 'run'), [rounds]);
    const latestRunKey = runs.at(-1)?.key ?? null;

    // Failure metadata describes the past. A retry hint is current only while
    // that failed run is the latest run of the same connected worker.
    const actionableFailureKey = useMemo(() => {
        const latestRun = runs.at(-1);
        if (!latestRun?.failure || latestRun.compacting || latestRun.failure.stage !== 'model_request'
            || !latestRun.failure.canContinue || view?.runActive) return null;
        if (!session?.connected || session.identity.state !== 'live') return null;
        const finished = latestRun.protocol.findLast(
            (item) => item.envelope.event === 'run_finished',
        )?.envelope;
        const worker = session.identity.worker_id;
        const latestEvent = items.findLast((item) => item.kind === 'event');
        if (!worker || finished?.worker_id !== worker
            || (latestEvent?.kind === 'event'
                && latestEvent.envelope.worker_id !== worker)) return null;
        return latestRun.key;
    }, [runs, session, view?.runActive, items]);

    // The worker history is a fallback for turns absent from hub replay. Keep
    // detailed live rounds, including their tool cards, when both sources
    // describe the same committed input. The projection supplies the missing
    // user text for an admitted input replayed without its panel outbox.
    const { olderHistory, historyForRun, restoredRuns, linkedInputs } = useMemo(() => {
        const baseline = view?.historySequence;
        const worker = view?.historyWorker;
        if (baseline === null || baseline === undefined || !worker) {
            return { olderHistory: history, historyForRun: new Map<string, HistoryTurn>(),
                restoredRuns: runs, linkedInputs: new Set<number>() };
        }
        // The published snapshot stays intact until all refresh pages validate.
        // New replay events can join it only through their own exact identities.
        return reconcileHistory(history, runs, baseline, worker);
    }, [history, runs, view?.historySequence, view?.historyWorker]);

    const displayedRounds = useMemo(() => {
        const restored = new Map(restoredRuns.map(round => [round.key, round]));
        return rounds.map(round => restored.get(round.key) ?? round);
    }, [rounds, restoredRuns]);

    // Which turns the reader has opened or closed by hand. Absent means the
    // default: the most recent few are open.
    const [toggled, setToggled] = useState<ReadonlyMap<string, boolean>>(new Map());
    useEffect(() => setToggled(new Map()), [selected]);
    const [historyToggled, setHistoryToggled] = useState<ReadonlyMap<number, boolean>>(new Map());
    useEffect(() => setHistoryToggled(new Map()), [selected]);

    // Disclosure state follows retained content, not every key ever seen in
    // this session. Keep the active pane's memory bounded after tail trimming.
    useEffect(() => {
        setToggled(current => {
            if (!current.size) return current;
            const live = new Set(rounds.map(round => round.key));
            const kept = new Map([...current].filter(([key]) => live.has(key)));
            return kept.size === current.size ? current : kept;
        });
    }, [rounds]);
    useEffect(() => {
        if (view?.historyLoading) return;
        setHistoryToggled(current => {
            if (!current.size) return current;
            const live = new Set(history.map(turn => turn.index));
            const kept = new Map([...current].filter(([index]) => live.has(index)));
            return kept.size === current.size ? current : kept;
        });
    }, [history, view?.historyLoading]);

    const openByDefault = useMemo(() => {
        const open = new Map<string, boolean>();
        runs.forEach((round, position) => {
            open.set(round.key, position >= runs.length - OPEN_ROUNDS);
        });
        return open;
    }, [runs]);

    const isOpen = (round: Round): boolean => {
        const chosen = toggled.get(round.key);
        if (chosen !== undefined) return chosen;
        return openByDefault.get(round.key) ?? true;
    };
    const toggle = useCallback((key: string, expanded: boolean) => {
        setToggled(current => new Map(current).set(key, !(current.get(key) ?? expanded)));
    }, []);
    const toggleHistory = useCallback((index: number, expanded: boolean) => {
        setHistoryToggled(current => new Map(current).set(index, !(current.get(index) ?? expanded)));
    }, []);

    const scroller = useRef<HTMLDivElement>(null);
    const { following, jumpToLatest } = useTranscriptScroll(scroller, active);

    // Classic desktop scrollbars consume width; overlay scrollbars do not.
    // Match that gutter in the sibling composer without rerendering messages.
    useLayoutEffect(() => {
        const node = scroller.current;
        const main = node?.closest('main');
        if (!node || !main) return;
        const update = () => {
            // Plan keeps this pane mounted but hidden; retain its last gutter.
            if (node.clientWidth === 0) return;
            main.style.setProperty(
                '--conversation-scrollbar', `${node.offsetWidth - node.clientWidth}px`,
            );
        };
        update();
        const observer = new ResizeObserver(update);
        observer.observe(node);
        return () => {
            observer.disconnect();
            main.style.removeProperty('--conversation-scrollbar');
        };
    }, [selected]);

    if (!selected) {
        return (
            <EmptyState
                className="flex-1"
                icon="empty-session"
                title="No session selected"
                detail="Pick one on the left, or create one and start its worker."
            />
        );
    }

    return (
        <div className="relative flex min-h-0 flex-1 flex-col">
            <div
                ref={scroller}
                data-testid="transcript"
                data-decision-fallback
                tabIndex={-1}
                style={{ overflowAnchor: 'none' }}
                className="min-h-0 flex-1 overflow-y-auto reading-scroll focus:outline-none"
            >
                <div className="reading-width conversation-space" data-testid="reading-surface">
                    {view?.transcriptNotices?.map(notice =>
                        <Line key={notice.id}><NoteLine item={notice} /></Line>)}
                    {dropped > 0 && (
                        <p className="text-xs text-ink-faint">
                            {dropped} earlier item{dropped === 1 ? '' : 's'} dropped to keep the
                            transcript bounded
                        </p>
                    )}

                    {view?.historyTruncated && (
                        <p className="text-xs text-ink-faint">
                            Older history was evicted from this panel to keep it responsive. Worker state is unchanged.
                        </p>
                    )}
                    {view?.historyLoading && (
                        <p className="text-xs text-ink-muted">loading conversation history…</p>
                    )}
                    {olderHistory.length > 0 && runs.length > 0 && (
                        <p data-testid="history-unmatched-notice" className="text-xs text-ink-muted">
                            Some restored history is shown separately because no matching replay identity is available.
                        </p>
                    )}
                    {olderHistory.map((turn, index) => <HistoryRound key={turn.index} turn={turn}
                        open={historyToggled.get(turn.index) ?? index >= olderHistory.length - OPEN_ROUNDS}
                        inputLinked={linkedInputs.has(turn.index)} onToggle={toggleHistory} />)}

                    {!view ? (
                        /* No `subscribed` frame yet: the transcript is on its way,
                           and saying "nothing yet" here would be a claim the panel
                           cannot support. */
                        <LoadingLines label="waiting for this session's transcript" lines={4} />
                    ) : rounds.length === 0 && olderHistory.length === 0 && !view.historyLoading ? (
                        <EmptyState
                            icon="empty-session"
                            title="Nothing in this transcript yet"
                            detail={session?.connected
                                ? 'Events appear here as the worker reports them. Send a message to start a run.'
                                : 'No worker is attached. Start one, then send a message.'}
                        />
                    ) : displayedRounds.map(round => (
                        <TranscriptRound key={round.key} round={round}
                            historicalInput={historyForRun.get(round.key) ?? null}
                            expanded={isOpen(round)} onToggle={toggle}
                            actionableFailure={round.key === actionableFailureKey}
                            sessionId={selected}
                            latestRun={round.key === latestRunKey} />
                    ))}

                    {view?.runActive && session?.connected && (
                        <RunActivity label={activityLabel(items)} />
                    )}
                </div>
            </div>

            {!following && (
                <button
                    type="button"
                    onClick={jumpToLatest}
                    className="absolute bottom-12 left-1/2 inline-flex -translate-x-1/2
                        animate-enter items-center gap-1 rounded-full bg-accent px-3 py-1
                        text-xs font-medium text-accent-ink shadow hover:bg-accent-hover
                        focus-visible:outline-2 focus-visible:outline-offset-2
                        focus-visible:outline-interactive"
                >
                    <Glyph name="latest" size="sm" />
                    jump to latest
                </button>
            )}

        </div>
    );
});

/** Stable round identity keeps unchanged summaries and disclosure trees asleep. */
const TranscriptRound = memo(function TranscriptRound({ round, historicalInput, expanded,
    actionableFailure, sessionId, latestRun, onToggle }: {
    round: Round;
    historicalInput: HistoryTurn | null;
    expanded: boolean;
    actionableFailure: boolean;
    sessionId: string;
    latestRun: boolean;
    onToggle: (key: string, expanded: boolean) => void;
}) {
    profileCount('roundView');
    return (
        <section
            data-testid="round"
            data-kind={round.kind}
        >
            {round.kind === 'run' && (
                <Line><RoundSummary
                    round={round}
                    historicalInput={historicalInput}
                    expanded={expanded}
                    onToggle={() => onToggle(round.key, expanded)}
                /></Line>
            )}
            {(round.kind === 'prelude' || expanded) && (
                <div className={round.kind === 'run' ? 'mt-2' : ''}>
                    <RoundBody round={round}
                        historicalInput={historicalInput}
                        actionableFailure={actionableFailure}
                        sessionId={sessionId}
                        latestRun={latestRun} />
                </div>
            )}
            {round.kind === 'run' && !expanded && (
                <div className="mt-1 space-y-1">
                    {round.notes.map((note) =>
                        <Line key={note.id}><NoteLine item={note} /></Line>)}
                    {round.problems.map((problem) => (
                        <Line key={problem.key}><ProblemLine problem={problem} /></Line>
                    ))}
                </div>
            )}
        </section>
    );
});
