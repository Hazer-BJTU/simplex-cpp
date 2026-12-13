/** Image coordinates are always relative to the exact PNG the worker reads. */
import { ToolFailure } from '../worker/tool-context.ts';

export interface Rect { x: number; y: number; width: number; height: number }
export interface Frame {
    id: string;
    width: number;
    height: number;
    bounds: Rect;
    layout: string;
    expires: number;
}
export type Action =
    | { action: 'move' | 'click' | 'double_click'; x: number; y: number; button: string }
    | { action: 'scroll'; dx: number; dy: number }
    | { action: 'key'; key: string; modifiers: string[] }
    | { action: 'type'; text: string };

export interface Job { input?: Action; region?: Rect; layout?: string; expires?: number }
export type Capture = Pick<Frame, 'width' | 'height' | 'bounds' | 'layout'> & { png: Buffer; sampledAt: number };

/** Each PNG pixel represents one cell of the source. Sample and click its center. */
export function sourcePixel(index: number, pixels: number, source: number): number {
    return Math.floor((index + 0.5) * source / pixels);
}

/** Crop on cell boundaries, including every sample even on high-DPI displays. */
function span(start: number, length: number, pixels: number, source: number): [number, number] {
    const first = Math.floor(start * source / pixels);
    const end = Math.max(Math.floor((start + length) * source / pixels),
        sourcePixel(start + length - 1, pixels, source) + 1);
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

export function observation(args: Record<string, unknown>, frame: Frame): Job {
    fields(args, 'frame_id', 'region');
    const area = args.region;
    check(area && typeof area === 'object' && !Array.isArray(area));
    const rect = area as Record<string, unknown>;
    fields(rect, 'left', 'top', 'width', 'height');
    const x = integer(rect.left, 0, frame.width - 1);
    const y = integer(rect.top, 0, frame.height - 1);
    const width = integer(rect.width, 1, frame.width - x);
    const height = integer(rect.height, 1, frame.height - y);
    const b = frame.bounds;
    const [left, w] = span(x, width, frame.width, b.width);
    const [top, h] = span(y, height, frame.height, b.height);
    return { layout: frame.layout, expires: frame.expires,
        region: { x: b.x + left, y: b.y + top, width: w, height: h } };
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
            const x = integer(args.x, 0, frame.width - 1);
            const y = integer(args.y, 0, frame.height - 1);
            const b = frame.bounds;
            return { action, button,
                x: b.x + sourcePixel(x, frame.width, b.width),
                y: b.y + sourcePixel(y, frame.height, b.height) };
        }
        case 'scroll': {
            fields(args, 'frame_id', 'action', 'dx', 'dy');
            const dx = integer(args.dx === undefined ? 0 : args.dx, -20, 20);
            const dy = integer(args.dy === undefined ? 0 : args.dy, -20, 20);
            check(dx || dy);
            return { action, dx, dy };
        }
        case 'key': {
            fields(args, 'frame_id', 'action', 'key', 'modifiers');
            const { key, modifiers = [] } = args;
            check(typeof key === 'string' && /^(?:[a-z0-9]|f[1-9]|f1[0-2]|backspace|delete|enter|tab|escape|space|up|down|right|left|home|end|pageup|pagedown)$/.test(key));
            check(Array.isArray(modifiers) && modifiers.length <= 4 && new Set(modifiers).size === modifiers.length
                && modifiers.every(m => ['shift', 'control', 'alt', 'command'].includes(m)));
            return { action, key, modifiers };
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
