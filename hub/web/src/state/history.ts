/** Validate a worker history page before it changes state or advances a cursor. */
import type { ContentPart, HistoryInputCursor, HistoryPage, HistoryTurn } from '../../../ui/index.ts';

function record(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function execution(value: unknown): boolean {
    return record(value) && ['worker_id', 'request_id', 'run_id'].every((key) =>
        typeof value[key] === 'string' && (value[key] as string).length > 0);
}

function index(value: unknown): value is number {
    return Number.isSafeInteger(value) && (value as number) >= 0;
}

function part(value: unknown): value is ContentPart {
    return record(value) && typeof value.type === 'string'
        && typeof value.raw === 'string' && typeof value.modality === 'string';
}

function parts(value: unknown): value is ContentPart[] {
    return Array.isArray(value) && value.length <= 128 && value.every(part);
}

function cursor(value: unknown): value is HistoryInputCursor {
    return record(value) && index(value.part) && index(value.offset);
}

export function sameInputCursor(a?: HistoryInputCursor, b?: HistoryInputCursor): boolean {
    return (a?.part ?? 0) === (b?.part ?? 0) && (a?.offset ?? 0) === (b?.offset ?? 0);
}

/** A partial text part continues at a UTF-8 boundary, never a JS character index. */
export function appendHistoryInput(previous: HistoryTurn, incoming: HistoryTurn,
    position: HistoryInputCursor): ContentPart[] | null {
    const { part, offset } = position;
    if (previous.user.length !== part + (offset ? 1 : 0)
        || previous.user.length + (previous.omitted_user_parts ?? 0)
            !== part + incoming.user.length + (incoming.omitted_user_parts ?? 0)) return null;
    if (!offset) return [...previous.user, ...incoming.user];
    const head = previous.user.at(-1), tail = incoming.user[0];
    if (!head?.truncated || !tail || head.type !== 'text' || tail.type !== 'text'
        || head.modality !== tail.modality || !tail.raw.length
        || new TextEncoder().encode(head.raw).length !== offset) return null;
    const raw = head.raw + tail.raw;
    if (head.bytes !== (tail.truncated ? tail.bytes : new TextEncoder().encode(raw).length)) return null;
    return [...previous.user.slice(0, -1), { ...tail, raw }, ...incoming.user.slice(1)];
}

/** Return null for malformed structure or a cursor inconsistent with its page. */
export function parseHistoryPage(value: unknown): HistoryPage | null {
    if (!record(value) || typeof value.request_id !== 'string'
        || value.request_id.length === 0 || !index(value.revision)) return null;
    for (const key of ['start', 'step', 'next', 'next_step', 'total']) {
        if (!index(value[key])) return null;
    }
    if (!Array.isArray(value.turns) || value.turns.length > 10
        || (value.next as number) > (value.total as number)
        || (value.start as number) > (value.total as number)
        || (value.start as number) + value.turns.length > (value.total as number)) return null;

    for (let turnOffset = 0; turnOffset < value.turns.length; turnOffset += 1) {
        const turn = value.turns[turnOffset];
        if (!record(turn) || !index(turn.index)
            || turn.index !== (value.start as number) + turnOffset
            || !parts(turn.user) || !Array.isArray(turn.steps)
            || !index(turn.omitted_steps)
            || turn.omitted_user_parts !== undefined && !index(turn.omitted_user_parts)) return null;
        if (turn.source !== undefined && !execution(turn.source)) return null;
        if (turn.internal_input !== undefined) {
            const source = turn.source;
            if (turn.internal_input !== 'auto_compact_continue' || turn.user.length !== 0
                || !execution(source)) return null;
        }
        let expectedStep = turnOffset === 0 ? value.step as number : 0;
        for (const step of turn.steps) {
            if (!record(step) || !index(step.index) || step.index !== expectedStep
                || step.commit_sequence !== undefined && (typeof step.commit_sequence !== 'string'
                    || !/^[1-9][0-9]{0,19}$/.test(step.commit_sequence))
                || step.execution !== undefined && !execution(step.execution)
                || !parts(step.content) || !index(step.tool_calls)
                || step.omitted_parts !== undefined && !index(step.omitted_parts)
                || step.reasoning !== undefined && !part(step.reasoning)) return null;
            expectedStep += 1;
        }
        if (turnOffset < value.turns.length - 1 && turn.omitted_steps !== 0) return null;
    }

    const start = value.user_cursor, next = value.next_user_cursor;
    if (start !== undefined && !cursor(start) || next !== undefined && !cursor(next)) return null;
    if (next) {
        const last = value.turns.at(-1);
        const from = value.turns.length === 1 ? start : undefined;
        if (!start || !last || value.next !== last.index
            || next.part !== (from?.part ?? 0) + last.user.length - (next.offset ? 1 : 0)) return null;
        if (next.offset) {
            const partial = last.user.at(-1);
            const offset = next.part === from?.part ? from.offset : 0;
            if (!partial?.truncated || partial.type !== 'text' || !partial.raw
                || next.offset !== offset + new TextEncoder().encode(partial.raw).length
                || !index(partial.bytes) || next.offset >= partial.bytes) return null;
        }
        if (value.next_step === 0) {
            if (last.steps.length || !last.user.length || !next.offset && !last.omitted_user_parts
                || value.turns.length === 1 && value.step !== 0) return null;
            return value as unknown as HistoryPage;
        }
        if (next.offset || last.omitted_user_parts) return null;
    }
    if (value.next_step === 0) {
        if (value.next !== (value.start as number) + value.turns.length
            || value.turns.some((turn) => turn.omitted_steps !== 0)) return null;
    } else {
        const last = value.turns.at(-1);
        const firstStep = value.turns.length === 1 ? value.step as number : 0;
        if (!last || value.next !== (value.start as number) + value.turns.length - 1
            || last.omitted_steps === 0
            || value.next_step !== firstStep + last.steps.length
            || (value.next_step as number) <= firstStep) return null;
    }
    return value as unknown as HistoryPage;
}
