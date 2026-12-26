/** Each frame maps the whole returned image to one desktop rectangle. */
import { ToolFailure } from '../worker/tool-context.ts';

const NORMALIZED_MAX = 1000;

// Fixed declarations select delivery. Tool arguments cannot opt a session into image replies.
export const directObserve = 'computer/observe-direct';
export const directAct = 'computer/act-direct';

export function isDirectDesktopRpc(route: string): boolean {
    return route === 'declared/' + directObserve || route === 'declared/' + directAct;
}

export interface Rect { x: number; y: number; width: number; height: number }
export interface View {
    width: number;
    height: number;
    bounds: Rect;
}
export interface Frame extends View {
    id: string;
    coordinateSpace: 'pixels' | 'normalized';
    views?: View[];
    layout: string;
    expires: number;
}
export type Action =
    | { action: 'move' | 'click' | 'double_click'; x: number; y: number; button: string }
    | { action: 'scroll'; dx: number; dy: number }
    | { action: 'key'; key: string; modifiers: string[]; holdMs?: number }
    | { action: 'type'; text: string };

export interface VisualWait { region: Rect; timeoutMs: number; stableMs: number }
export interface Job {
    maxEdge: number;
    input?: Action;
    region?: Rect;
    regions?: Rect[];
    layout?: string;
    expires?: number;
    waitMs?: number;
    waitFor?: VisualWait;
    /** true binds the foreground window. Only the Hub can supply a saved identity. */
    window?: true | string;
}
export type ImageView = View & { png: Buffer };
export type Capture = ImageView & {
    layout: string;
    views?: ImageView[];
    sampledAt: number;
    window?: string;
    waitStatus?: 'stable' | 'timeout' | 'unchanged';
};

/** Legacy pixel coordinates refer to the center of the corresponding PNG cell. */
function sourcePixel(index: number, pixels: number, source: number): number {
    return Math.floor((index + 0.5) * source / pixels);
}

/** Map fractions directly to the desktop so PNG rounding cannot shift the target. */
function point(value: unknown, pixels: number, source: number, normalized: boolean): number {
    if (!normalized) return sourcePixel(integer(value, 0, pixels - 1), pixels, source);
    const position = integer(value, 0, NORMALIZED_MAX);
    return Math.min(source - 1, Math.floor(position * source / NORMALIZED_MAX));
}

function span(offset: unknown, size: unknown, pixels: number, source: number, normalized: boolean): [number, number] {
    const units = normalized ? NORMALIZED_MAX : pixels;
    const start = integer(offset, 0, units - 1);
    const length = integer(size, 1, units - start);
    // Include every source pixel that contributed to the selected area during downscaling.
    const first = Math.floor(start * source / units);
    const end = Math.ceil((start + length) * source / units);
    return [first, end - first];
}

function check(valid: unknown): asserts valid {
    if (!valid) throw new ToolFailure('invalid_arguments', 'invalid action fields or out-of-frame coordinates');
}

function fields(args: Record<string, unknown>, ...allowed: string[]): void {
    check(Object.keys(args).every(key => allowed.includes(key)));
}

function integer(value: unknown, min: number, max: number): number {
    check(typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max);
    return value;
}

function rectangle(area: unknown, frame: Frame): Rect {
    check(area && typeof area === 'object' && !Array.isArray(area));
    const rect = area as Record<string, unknown>;
    fields(rect, 'left', 'top', 'width', 'height');
    const normalized = frame.coordinateSpace === 'normalized';
    const b = frame.bounds;
    const [left, w] = span(rect.left, rect.width, frame.width, b.width, normalized);
    const [top, h] = span(rect.top, rect.height, frame.height, b.height, normalized);
    return { x: b.x + left, y: b.y + top, width: w, height: h };
}

export function observation(args: Record<string, unknown>, frame: Frame): Omit<Job, 'maxEdge'> {
    if (args.regions !== undefined) {
        fields(args, 'frame_id', 'regions');
        check(Array.isArray(args.regions) && args.regions.length >= 1 && args.regions.length <= 4);
        return { layout: frame.layout, expires: frame.expires,
            regions: args.regions.map(area => rectangle(area, frame)) };
    }
    fields(args, 'frame_id', 'region');
    return { layout: frame.layout, expires: frame.expires, region: rectangle(args.region, frame) };
}

/** View 0 is the primary image. Additional views share its one-use frame. */
export function selectView(frame: Frame, viewId: unknown): Frame {
    if (viewId === undefined || viewId === 0) return frame;
    const views = frame.views ?? [];
    const index = integer(viewId, 1, views.length);
    return { ...frame, ...views[index - 1]! };
}

export function actionJob(args: Record<string, unknown>, frame: Frame): Omit<Job, 'maxEdge'> & { input: Action } {
    const { wait_ms = 150, wait_for, ...action } = args;
    const waitMs = integer(wait_ms, 0, 5000);
    const job = { input: input(action, frame), layout: frame.layout, expires: frame.expires, waitMs };
    if (wait_for === undefined) return job;
    check(wait_for && typeof wait_for === 'object' && !Array.isArray(wait_for));
    const wait = wait_for as Record<string, unknown>;
    fields(wait, 'timeout_ms', 'stable_ms', 'region');
    const timeoutMs = integer(wait.timeout_ms === undefined ? 2500 : wait.timeout_ms, 200, 5000);
    const stableMs = integer(wait.stable_ms === undefined ? 200 : wait.stable_ms, 50, 1000);
    check(waitMs + stableMs <= timeoutMs);
    const region = wait.region === undefined ? frame.bounds : rectangle(wait.region, frame);
    return { ...job, waitFor: { region, timeoutMs, stableMs } };
}

export function input(args: Record<string, unknown>, frame: Frame): Action {
    const { action } = args;
    switch (action) {
        case 'click':
        case 'double_click':
        case 'move': {
            fields(args, 'frame_id', 'action', 'x', 'y', ...(action === 'move' ? [] : ['button']));
            const button = args.button === undefined ? 'left' : args.button;
            check(button === 'left' || button === 'right' || button === 'middle');
            const normalized = frame.coordinateSpace === 'normalized';
            const b = frame.bounds;
            return { action, button,
                x: b.x + point(args.x, frame.width, b.width, normalized),
                y: b.y + point(args.y, frame.height, b.height, normalized) };
        }
        case 'scroll': {
            fields(args, 'frame_id', 'action', 'dx', 'dy');
            const dx = integer(args.dx === undefined ? 0 : args.dx, -20, 20);
            const dy = integer(args.dy === undefined ? 0 : args.dy, -20, 20);
            check(dx || dy);
            return { action, dx, dy };
        }
        case 'key': {
            fields(args, 'frame_id', 'action', 'key', 'modifiers', 'hold_ms');
            const { key, modifiers = [] } = args;
            check(typeof key === 'string' && /^(?:[a-z0-9]|f[1-9]|f1[0-2]|backspace|delete|enter|tab|escape|space|up|down|right|left|home|end|pageup|pagedown)$/.test(key));
            check(Array.isArray(modifiers) && modifiers.length <= 4 && new Set(modifiers).size === modifiers.length
                && modifiers.every(m => ['shift', 'control', 'alt', 'command'].includes(m)));
            return { action, key, modifiers,
                ...(args.hold_ms === undefined ? {} : { holdMs: integer(args.hold_ms, 1, 500) }) };
        }
        case 'type': {
            fields(args, 'frame_id', 'action', 'text');
            const { text } = args;
            check(typeof text === 'string' && text.length > 0 && text.length <= 512 && !/[\x00-\x1f\x7f]/.test(text));
            // RobotJS's X11 path narrows to a char. Other backends emit one UTF-16 unit.
            if (/[\ud800-\udfff]/.test(text) || (process.platform === 'linux' && /[^\x20-\x7e]/.test(text))) {
                throw new ToolFailure('unsupported_text', 'text cannot be typed reliably on this platform');
            }
            return { action, text };
        }
        default:
            throw new ToolFailure('unsupported_action', 'unknown desktop action');
    }
}
