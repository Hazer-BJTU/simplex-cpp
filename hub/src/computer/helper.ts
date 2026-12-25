/** One disposable native process per operation. No tool routes or filesystem writes. */
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { desktopLayout, type Display, type Layout } from './display.ts';
import type { Action, Capture, ImageView, Job, Rect } from './operations.ts';
import { signature, validateBitmap, waitForChange, type Bitmap } from './visual-wait.ts';
import { foreground, type WindowGuard } from './window.ts';

interface Robot {
    setXDisplayName(name: string): void;
    getDisplays(): Display[];
    getScreenCapturePermission(): boolean | null;
    getAccessibilityPermission(): boolean | null;
    screen: { capture(x: number, y: number, width: number, height: number): Bitmap };
    moveMouse(x: number, y: number): void;
    mouseClick(button: string, double: boolean): void;
    scrollMouse(dx: number, dy: number): void;
    setKeyboardDelay(ms: number): void;
    keyTap(key: string, modifiers: string[]): void;
    typeString(text: string): void;
}

type Encoder = (bitmap: { width: number; height: number; data: Buffer },
    options: { colorType: number; deflateLevel: number }) => Buffer;

function send(message: object): void {
    process.send!(message, () => process.disconnect?.());
}

/** A click step carries the number of complete clicks since the pointer move. */
interface Step { run: () => void; clicksDispatched?: 0 | 1 }

/** Each step must leave all keys and buttons released before asking for another grant. */
function* steps(robot: Robot, input: Action, bound: boolean): Generator<Step> {
    switch (input.action) {
        case 'move':
        case 'click':
        case 'double_click':
            yield { run: () => robot.moveMouse(input.x, input.y) };
            if (input.action === 'move') break;
            // RobotJS performs both Windows clicks inside one native call.
            // Bound windows need a fresh grant and target check between them.
            yield { clicksDispatched: 0, run: () => robot.mouseClick(input.button, !bound && input.action === 'double_click') };
            if (bound && input.action === 'double_click') {
                yield { clicksDispatched: 1, run: () => robot.mouseClick(input.button, false) };
            }
            break;
        case 'scroll': {
            // RobotJS uses native wheel deltas on Windows, pixels on macOS and
            // X11 button steps. Positive native values move left and up.
            const step = process.platform === 'win32' ? 120 : process.platform === 'darwin' ? 40 : 1;
            yield { run: () => robot.scrollMouse(-input.dx * step, -input.dy * step) };
            break;
        }
        case 'type':
            for (const character of input.text) yield { run: () => robot.typeString(character) };
            break;
        case 'key': yield { run: () => robot.keyTap(input.key, input.modifiers) }; break;
    }
}

/** Average the source area covered by each PNG pixel so thin strokes survive downscaling. */
function rgba(bitmap: Bitmap, width: number, height: number): Buffer {
    const { image, byteWidth, bytesPerPixel: stride } = bitmap;
    const data = Buffer.allocUnsafe(width * height * 4);
    const area = bitmap.width * bitmap.height;
    let offset = 0;
    // Multiply each axis by its output size so the overlap weights are integers.
    // Every output cell then covers exactly bitmap.width * bitmap.height units.
    for (let y = 0; y < height; ++y) {
        const top = y * bitmap.height;
        const bottom = top + bitmap.height;
        const firstRow = Math.floor(top / height);
        for (let x = 0; x < width; ++x) {
            const left = x * bitmap.width;
            const right = left + bitmap.width;
            const firstColumn = Math.floor(left / width);
            let red = 0, green = 0, blue = 0;
            for (let row = firstRow; row * height < bottom; ++row) {
                const dy = Math.min(bottom, (row + 1) * height) - Math.max(top, row * height);
                let pixel = row * byteWidth + firstColumn * stride;
                for (let col = firstColumn; col * width < right; ++col, pixel += stride) {
                    const dx = Math.min(right, (col + 1) * width) - Math.max(left, col * width);
                    const weight = dx * dy;
                    red += image[pixel + 2]! * weight;
                    green += image[pixel + 1]! * weight;
                    blue += image[pixel]! * weight;
                }
            }
            data[offset++] = Math.round(red / area);
            data[offset++] = Math.round(green / area);
            data[offset++] = Math.round(blue / area);
            data[offset++] = 255;
        }
    }
    return data;
}

/** Slice the native bitmap before scaling. Keep its original row stride,
 * including padding, and account for HiDPI points vs bitmap pixels. */
function crop(bitmap: Bitmap, bounds: Rect, area: Rect): Bitmap {
    const left = area.x - bounds.x, top = area.y - bounds.y;
    if (left < 0 || top < 0 || left + area.width > bounds.width || top + area.height > bounds.height) {
        throw new Error('region outside capture');
    }
    const x = Math.floor(left * bitmap.width / bounds.width);
    const y = Math.floor(top * bitmap.height / bounds.height);
    const width = Math.ceil((left + area.width) * bitmap.width / bounds.width) - x;
    const height = Math.ceil((top + area.height) * bitmap.height / bounds.height) - y;
    return { ...bitmap, width, height, image: bitmap.image.subarray(y * bitmap.byteWidth + x * bitmap.bytesPerPixel) };
}

function encodeView(bitmap: Bitmap, encode: Encoder, bounds: Rect, maxEdge: number, limit: number): ImageView {
    const longest = Math.max(bitmap.width, bitmap.height);
    // Limit pixels before encoding. Larger operator limits may still require
    // a smaller PNG to fit two frames in modality_assist's 16 MiB budget.
    for (let edge = Math.min(maxEdge, longest); edge >= 1; edge = Math.ceil(edge / 2)) {
        const width = Math.max(1, Math.round(bitmap.width * edge / longest));
        const height = Math.max(1, Math.round(bitmap.height * edge / longest));
        const data = rgba(bitmap, width, height);
        const png = encode({ width, height, data }, { colorType: 2, deflateLevel: 3 });
        if (png.length <= limit) return { png, width, height, bounds };
        if (edge === 1) break;
    }
    throw new Error('screenshot too large');
}

function capture(robot: Robot, encode: Encoder, bounds: Rect, layout: string, job: Job): Capture {
    if (bounds.width * bounds.height > 34_000_000) throw new Error('display too large');
    const sampledAt = Date.now();
    const bitmap = robot.screen.capture(bounds.x, bounds.y, bounds.width, bounds.height);
    validateBitmap(bitmap);
    // Bound aggregate PNGs to 8 MiB, even for direct replies. Bound multi-view
    // encoding work separately to eight megapixels of first-pass output.
    const count = 1 + (job.regions?.length ?? 0);
    const limit = Math.floor(8 * 1024 * 1024 / count);
    const edge = count === 1 ? job.maxEdge : Math.min(job.maxEdge, Math.floor(Math.sqrt(8_388_608 / count)));
    const result: Capture = { ...encodeView(bitmap, encode, bounds, edge, limit), layout, sampledAt };
    if (job.regions) {
        result.views = job.regions.map(area => encodeView(crop(bitmap, bounds, area), encode, area, edge, limit));
    }
    return result;
}

function main(): void {
    if (process.platform === 'linux' && (!process.env.DISPLAY || process.env.WAYLAND_DISPLAY
        || process.env.XDG_SESSION_TYPE === 'wayland')) {
        return send({ error: 'unsupported_environment' });
    }
    if (process.platform === 'win32' && process.env.SESSIONNAME?.toLowerCase() === 'services') {
        return send({ error: 'unsupported_environment' });
    }
    const require = createRequire(import.meta.url);
    const dependencies = process.argv[2]!;
    let robot: Robot;
    let encode: Encoder;
    try {
        robot = require(join(dependencies, 'robotjs'));
        encode = require(join(dependencies, 'pngjs')).PNG.sync.write;
    } catch {
        return send({ error: 'backend_unavailable' });
    }
    // RobotJS otherwise tries :0.0 before DISPLAY, including in virtual desktops.
    if (process.platform === 'linux') robot.setXDisplayName(process.env.DISPLAY!);
    if (robot.getScreenCapturePermission() === false) return send({ error: 'permission_denied' });
    process.once('message', async (job: Job) => {
        let uncertain = false;
        let dispatched = false;
        let display: Layout;
        try { display = desktopLayout(robot.getDisplays()); }
        catch { return send({ error: 'desktop_unavailable' }); }
        try {
            const { bounds, id: layout } = display;
            if (job.layout && layout !== job.layout) return send({ error: 'stale_frame' });
            let guard: WindowGuard | undefined;
            if (job.window !== undefined) {
                if (process.platform !== 'win32') return send({ error: 'window_binding_unavailable' });
                try { guard = foreground(require(join(dependencies, 'koffi')), job.window); }
                catch { return send({ error: 'window_binding_unavailable' }); }
                if (!guard.matches()) return send({ error: 'focus_lost' });
            }
            let waitStatus: Capture['waitStatus'];
            if (job.input) {
                if (robot.getAccessibilityPermission() === false) return send({ error: 'permission_denied' });
                if (job.input.action === 'key' && job.input.holdMs !== undefined) {
                    // RobotJS applies this delay both inside keyTap and after release.
                    // Keep both transitions in one synchronous native grant.
                    robot.setKeyboardDelay(job.input.holdMs);
                }
                const wait = job.waitFor;
                const sample = (rect: Rect) => {
                    if (guard && !guard.matches()) throw new FocusLost();
                    if (rect.width * rect.height > 34_000_000) throw new Error('display too large');
                    return signature(robot.screen.capture(rect.x, rect.y, rect.width, rect.height));
                };
                const before = wait && sample(wait.region);
                for (const { run, clicksDispatched } of steps(robot, job.input, !!guard)) {
                    // Preserve RobotJS's inter-click pause, before requesting the next grant.
                    if (clicksDispatched === 1) await delay(200);
                    const afterMove = clicksDispatched !== undefined;
                    const grant = new Promise<unknown>(resolve => process.once('message', resolve));
                    process.send!({ inputReady: true, clicksDispatched });
                    const granted = await grant === 'input';
                    const stop = (reason: 'focus_lost' | 'stale_frame') => send({
                        error: uncertain && !afterMove ? 'delivery_unknown' : reason, clicksDispatched,
                    });
                    if (!granted) return stop('stale_frame');
                    if (afterMove) {
                        // A primary swap can leave framebuffer dimensions unchanged.
                        try { if (desktopLayout(robot.getDisplays()).id !== layout) return stop('stale_frame'); }
                        catch { return stop('stale_frame'); }
                    }
                    if (guard && !guard.matches(job.input, afterMove)) return stop('focus_lost');
                    if (job.expires === undefined || Date.now() >= job.expires) return stop('stale_frame');
                    uncertain = true;
                    try { run(); }
                    catch { return send({ error: 'input_release_unknown' }); }
                }
                dispatched = true;
                process.send!({ dispatched });
                const waitMs = job.waitMs ?? 150;
                if (wait && before) waitStatus = await waitForChange(before, wait, waitMs, () => sample(wait.region));
                else await delay(waitMs);
                if (desktopLayout(robot.getDisplays()).id !== layout) return send({ error: 'stale_frame' });
            } else if (job.expires !== undefined && Date.now() >= job.expires) {
                return send({ error: 'stale_frame' });
            }
            if (guard && !guard.matches()) return send({ error: 'focus_lost' });
            const result = capture(robot, encode, job.region ?? bounds, layout, job);
            if (guard) {
                if (!guard.matches()) return send({ error: 'focus_lost' });
                result.window = guard.id;
            }
            if (waitStatus) result.waitStatus = waitStatus;
            // Discard the pixels if RandR changed while sampling or encoding.
            if (desktopLayout(robot.getDisplays()).id !== layout) return send({ error: 'stale_frame' });
            send({ result });
        } catch (error) {
            if (error instanceof FocusLost) return send({ error: 'focus_lost' });
            send({ error: uncertain && !dispatched ? 'delivery_unknown' : 'capture_failed' });
        }
    });
    process.send!({ ready: true });
}

class FocusLost extends Error {}

try { main(); } catch { send({ error: 'desktop_unavailable' }); }
