/** One disposable native process per operation. No tool routes or filesystem writes. */
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { desktopLayout, type Display, type Layout } from './display.ts';
import { sourcePixel, type Action, type Capture, type Job, type Rect } from './operations.ts';

interface Bitmap {
    image: Buffer;
    byteWidth: number;
    bytesPerPixel: number;
    width: number;
    height: number;
}

interface Robot {
    setXDisplayName(name: string): void;
    getDisplays(): Display[];
    getScreenCapturePermission(): boolean | null;
    getAccessibilityPermission(): boolean | null;
    screen: { capture(x: number, y: number, width: number, height: number): Bitmap };
    moveMouse(x: number, y: number): void;
    mouseClick(button: string, double: boolean): void;
    scrollMouse(dx: number, dy: number): void;
    keyTap(key: string, modifiers: string[]): void;
    typeString(text: string): void;
}

type Encoder = (bitmap: { width: number; height: number; data: Buffer },
    options: { colorType: number; deflateLevel: number }) => Buffer;

function send(message: object): void {
    process.send!(message, () => process.disconnect?.());
}

/** Each step must leave all keys and buttons released before asking for another grant. */
function* steps(robot: Robot, input: Action): Generator<() => void> {
    switch (input.action) {
        case 'move':
        case 'click':
        case 'double_click':
            yield () => robot.moveMouse(input.x, input.y);
            if (input.action !== 'move') yield () => robot.mouseClick(input.button, input.action === 'double_click');
            break;
        case 'scroll': {
            // RobotJS uses native wheel deltas on Windows, pixels on macOS and
            // X11 button steps. Positive native values move left and up.
            const step = process.platform === 'win32' ? 120 : process.platform === 'darwin' ? 40 : 1;
            yield () => robot.scrollMouse(-input.dx * step, -input.dy * step);
            break;
        }
        case 'type':
            for (const character of input.text) yield () => robot.typeString(character);
            break;
        case 'key': yield () => robot.keyTap(input.key, input.modifiers); break;
    }
}

function capture(robot: Robot, encode: Encoder, bounds: Rect, layout: string): Capture {
    if (bounds.width * bounds.height > 34_000_000) throw new Error('display too large');
    const sampledAt = Date.now();
    const bitmap = robot.screen.capture(bounds.x, bounds.y, bounds.width, bounds.height);
    const { image, byteWidth, bytesPerPixel: stride } = bitmap;
    if (![3, 4].includes(stride) || byteWidth < stride * bitmap.width
        || image.length < byteWidth * bitmap.height) throw new Error('unsupported bitmap');
    // Preserve two frames within modality_assist's 16 MiB combined input budget.
    for (let step = 1; step <= Math.max(bitmap.width, bitmap.height); step *= 2) {
        const width = Math.ceil(bitmap.width / step);
        const height = Math.ceil(bitmap.height / step);
        const data = Buffer.allocUnsafe(width * height * 4);
        let offset = 0;
        for (let y = 0; y < height; ++y) {
            const row = sourcePixel(y, height, bitmap.height) * byteWidth;
            for (let x = 0; x < width; ++x) {
                const pixel = row + sourcePixel(x, width, bitmap.width) * stride;
                data[offset++] = image[pixel + 2]!;
                data[offset++] = image[pixel + 1]!;
                data[offset++] = image[pixel]!;
                data[offset++] = 255;
            }
        }
        const png = encode({ width, height, data }, { colorType: 2, deflateLevel: 3 });
        if (png.length <= 8 * 1024 * 1024) return { png, width, height, bounds, layout, sampledAt };
    }
    throw new Error('screenshot too large');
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
            if (job.input) {
                if (robot.getAccessibilityPermission() === false) return send({ error: 'permission_denied' });
                for (const step of steps(robot, job.input)) {
                    // Recheck after both the move and the button grant. A primary
                    // swap can leave the framebuffer dimensions unchanged.
                    const afterMove = uncertain && (job.input.action === 'click' || job.input.action === 'double_click');
                    const grant = new Promise<unknown>(resolve => process.once('message', resolve));
                    process.send!({ inputReady: true });
                    const granted = await grant === 'input';
                    if (afterMove) {
                        let current: Layout;
                        try { current = desktopLayout(robot.getDisplays()); }
                        catch { return send({ error: 'pointer_moved_only' }); }
                        if (current.id !== layout) return send({ error: 'pointer_moved_only' });
                    }
                    if (!granted || job.expires === undefined || Date.now() >= job.expires) {
                        if (afterMove) return send({ error: 'pointer_moved_only' });
                        return send({ error: uncertain ? 'delivery_unknown' : 'stale_frame' });
                    }
                    uncertain = true;
                    try { step(); }
                    catch { return send({ error: 'input_release_unknown' }); }
                }
                dispatched = true;
                process.send!({ dispatched });
                await delay(150);
                if (desktopLayout(robot.getDisplays()).id !== layout) return send({ error: 'stale_frame' });
            } else if (job.expires !== undefined && Date.now() >= job.expires) {
                return send({ error: 'stale_frame' });
            }
            const result = capture(robot, encode, job.region ?? bounds, layout);
            // Discard the pixels if RandR changed while sampling or encoding.
            if (desktopLayout(robot.getDisplays()).id !== layout) return send({ error: 'stale_frame' });
            send({ result });
        } catch {
            send({ error: uncertain && !dispatched ? 'delivery_unknown' : 'capture_failed' });
        }
    });
    process.send!({ ready: true });
}

try { main(); } catch { send({ error: 'desktop_unavailable' }); }
