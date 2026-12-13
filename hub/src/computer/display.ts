import { execFileSync } from 'node:child_process';
import type { Rect } from './operations.ts';

export interface Display extends Rect { isMain: boolean }
export interface Layout { bounds: Rect; id: string }

function requireLayout(condition: unknown): asserts condition {
    if (!condition) throw new Error('cannot establish the primary display');
}

/** X11 RobotJS exposes the root framebuffer. Only RandR identifies the output within it. */
export function x11Layout(report: string, root: Rect): Layout {
    const screen = /^Screen \d+: .*current (\d+) x (\d+),/.exec(report);
    requireLayout(screen && root.x === 0 && root.y === 0
        && Number(screen[1]) === root.width && Number(screen[2]) === root.height);
    const outputs: { header: string; primary: boolean; bounds: Rect }[] = [];
    // --verbose includes the active mode ID, rotation, transform and panning.
    // A transformed output may cover a different part of the root than its mode.
    const sections = report.trimEnd().split(/\n(?=\S)/);
    for (const section of sections.slice(1)) {
        const header = section.split('\n', 1)[0]!;
        const output = /^\S+ (connected|disconnected|unknown connection)(?: (primary))?(?: (.*))?$/.exec(header);
        requireLayout(output);
        const rest = output[3] ?? '';
        const mode = /^(\d+)x(\d+)\+(\d+)\+(\d+)(?: |$)/.exec(rest);
        if (!mode) {
            // Inactive connectors have no position and cannot be selected as primary.
            requireLayout(!output[2] && (!rest || rest.startsWith('(') || rest.startsWith('normal ')));
            continue;
        }
        requireLayout(output[1] === 'connected' && !/\bpanning\b/i.test(section));
        const transform = /^\s*Transform:\s+([0-9.+\-\s]+)/m.exec(section);
        requireLayout(transform && transform[1]!.trim().split(/\s+/).map(Number).join() === '1,0,0,0,1,0,0,0,1');
        const bounds = { width: Number(mode[1]), height: Number(mode[2]), x: Number(mode[3]), y: Number(mode[4]) };
        requireLayout(bounds.width > 0 && bounds.height > 0
            && bounds.x + bounds.width <= root.width && bounds.y + bounds.height <= root.height);
        outputs.push({ header, primary: !!output[2], bounds });
    }
    const primary = outputs.length === 1 ? outputs : outputs.filter(o => o.primary);
    requireLayout(primary.length === 1);
    return { bounds: primary[0]!.bounds, id: JSON.stringify([screen[0], ...outputs.map(o => o.header)]) };
}

export function desktopLayout(displays: Display[]): Layout {
    const main = displays.find(d => d.isMain);
    requireLayout(main && main.width > 0 && main.height > 0);
    if (process.platform === 'linux') {
        const report = execFileSync('xrandr', ['--current', '--verbose'], {
            encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'],
            env: { ...process.env, LC_ALL: 'C' },
        });
        return x11Layout(report, main);
    }
    const { x, y, width, height } = main;
    return { bounds: { x, y, width, height }, id: JSON.stringify(displays) };
}
