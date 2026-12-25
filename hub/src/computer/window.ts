/** Optional Win32 focus checks in the disposable desktop helper only. */
import type { Action } from './operations.ts';

interface Koffi {
    struct(name: string, fields: Record<string, string>): unknown;
    load(name: string): { func(signature: string): (...args: unknown[]) => number | bigint };
}

export interface WindowGuard {
    id: string;
    matches(input?: Action, afterMove?: boolean): boolean;
}

/** Never accept a window handle from the caller or try to focus a window. */
export function foreground(koffi: Koffi, target: true | string): WindowGuard {
    const user = koffi.load('user32.dll');
    koffi.struct('POINT', { x: 'int32_t', y: 'int32_t' });
    const active = user.func('uintptr_t __stdcall GetForegroundWindow()');
    const owner = user.func('uint32_t __stdcall GetWindowThreadProcessId(uintptr_t, _Out_ uint32_t *)');
    const cursor = user.func('int __stdcall GetCursorPos(_Out_ POINT *)');
    const atPoint = user.func('uintptr_t __stdcall WindowFromPoint(POINT)');
    const ancestor = user.func('uintptr_t __stdcall GetAncestor(uintptr_t, uint32_t)');
    const identity = (handle: number | bigint) => {
        const pid = [0];
        const thread = handle && owner(handle, pid);
        return thread && pid[0] ? [handle, pid[0], thread].join('/') : '';
    };
    const id = target === true ? identity(active()) : target;
    return {
        id,
        matches(input, afterMove) {
            if (!id || identity(active()) !== id) return false;
            if (!input || input.action === 'key' || input.action === 'type') return true;
            const point = { x: 0, y: 0 };
            if (input.action === 'scroll' || afterMove) {
                if (!cursor(point)) return false;
                if (input.action !== 'scroll' && (point.x !== input.x || point.y !== input.y)) return false;
            } else {
                point.x = input.x;
                point.y = input.y;
            }
            // GA_ROOT resolves child controls to their owning top-level window.
            const hit = atPoint(point);
            return !!hit && identity(ancestor(hit, 2)) === id;
        },
    };
}
