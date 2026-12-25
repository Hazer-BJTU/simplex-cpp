/** Compare small local samples. Only the final desktop view is encoded and published. */
import { setTimeout as delay } from 'node:timers/promises';
import type { Capture, VisualWait } from './operations.ts';

export interface Bitmap {
    image: Buffer;
    byteWidth: number;
    bytesPerPixel: number;
    width: number;
    height: number;
}

export function validateBitmap(bitmap: Bitmap): void {
    const { image, width, height, byteWidth, bytesPerPixel: stride } = bitmap;
    if (width < 1 || height < 1 || ![3, 4].includes(stride) || byteWidth < stride * width
        || image.length < byteWidth * height) throw new Error('unsupported bitmap');
}

/** Sample at most 256 x 192 cell centers, ignoring alpha and row padding. */
export function signature(bitmap: Bitmap): Buffer {
    validateBitmap(bitmap);
    const { width, height, byteWidth, bytesPerPixel, image } = bitmap;
    const cols = Math.min(width, 256), rows = Math.min(height, 192);
    const result = Buffer.allocUnsafe(cols * rows * 3);
    let offset = 0;
    for (let y = 0; y < rows; ++y) {
        const row = Math.floor((y + 0.5) * height / rows) * byteWidth;
        for (let x = 0; x < cols; ++x) {
            const i = row + Math.floor((x + 0.5) * width / cols) * bytesPerPixel;
            result[offset++] = image[i]!;
            result[offset++] = image[i + 1]!;
            result[offset++] = image[i + 2]!;
        }
    }
    return result;
}

function changed(a: Buffer, b: Buffer): boolean {
    if (a.length !== b.length) return true;
    // Ignore slight color noise and isolated changes on large surfaces.
    const threshold = Math.ceil(a.length / 3 * 0.001);
    let count = 0;
    for (let i = 0; i < a.length; i += 3) {
        if ((Math.abs(a[i]! - b[i]!) > 16 || Math.abs(a[i + 1]! - b[i + 1]!) > 16
            || Math.abs(a[i + 2]! - b[i + 2]!) > 16) && ++count >= threshold) return true;
    }
    return false;
}

/** The first pause counts against the deadline. An unchanged screen cannot satisfy the wait. */
export async function waitForChange(before: Buffer, wait: VisualWait, waitMs: number,
    sample: () => Buffer): Promise<NonNullable<Capture['waitStatus']>> {
    const deadline = performance.now() + wait.timeoutMs;
    let candidate: Buffer | undefined;
    let since = 0;
    let pause = waitMs;
    for (;;) {
        await delay(pause);
        if (performance.now() >= deadline) return candidate ? 'timeout' : 'unchanged';
        const current = sample();
        const now = performance.now();
        // A slow capture can finish after the deadline even if it started in time.
        if (now >= deadline) return candidate || changed(before, current) ? 'timeout' : 'unchanged';
        if (changed(candidate ?? before, current)) {
            candidate = current;
            since = now;
        } else if (candidate && now - since >= wait.stableMs) {
            return 'stable';
        }
        pause = Math.min(100, deadline - now);
    }
}
