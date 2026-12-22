/** Private substitutes for the optional modules in the real helper child. */
import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { promisify } from 'node:util';

/** Run the exact catalogue check that operators copy from the guide. */
export function checkDesktop(ctx, session, ...args) {
    const guide = readFileSync(new URL('../../../docs/deployment/computer-use.md', import.meta.url), 'utf8')
        .replaceAll('\r\n', '\n');
    const script = join(ctx.config.dataDir, 'check-desktop.mjs');
    writeFileSync(script, guide.split('```js\n')[1].split('```')[0]);
    return promisify(execFile)(process.execPath, [script, session.id, ...args],
        { env: { ...process.env, HUB_URL: ctx.base }, timeout: 10000 });
}

export function output(name, geometry, primary = false) {
    return [
        name + ' connected ' + (primary ? 'primary ' : '') + geometry + ' (0x3a) normal (normal)',
        '    Transform: 1.000000 0.000000 0.000000',
        '               0.000000 1.000000 0.000000',
        '               0.000000 0.000000 1.000000',
        '               filter:',
    ].join('\n');
}

export function report(width, height, outputs = [output('screen', width + 'x' + height + '+0+0')]) {
    return ['Screen 0: minimum 1 x 1, current ' + width + ' x ' + height + ', maximum 8192 x 8192',
        ...outputs].join('\n') + '\n';
}

export function fakeDesktop(t, root, width, height) {
    const folder = join(root, 'computer-use');
    mkdirSync(folder, { recursive: true });
    function install(module, source) {
        const directory = join(folder, 'node_modules', module);
        mkdirSync(directory, { recursive: true });
        writeFileSync(join(directory, 'index.cjs'), source);
        writeFileSync(join(directory, 'package.json'), '{"main":"index.cjs"}');
    }
    const layout = join(folder, 'xrandr.txt');
    if (process.platform === 'win32' && process.env.SESSIONNAME?.toLowerCase() === 'services') {
        // The Windows runner can be a service. Simulate an interactive session
        // only for this fixture, which supplies its own RobotJS and PNG modules.
        const session = process.env.SESSIONNAME;
        t.after(() => { process.env.SESSIONNAME = session; });
        process.env.SESSIONNAME = 'Console';
    }
    if (process.platform === 'linux') {
        const env = { ...process.env };
        t.after(() => {
            for (const key of ['DISPLAY', 'XDG_SESSION_TYPE', 'WAYLAND_DISPLAY', 'PATH']) {
                if (env[key] === undefined) delete process.env[key];
                else process.env[key] = env[key];
            }
        });
        process.env.DISPLAY = ':fake';
        process.env.XDG_SESSION_TYPE = 'x11';
        delete process.env.WAYLAND_DISPLAY;
        writeFileSync(layout, report(width, height));
        writeFileSync(join(folder, 'xrandr'), '#!/bin/sh\ncat "$0.txt"\n', { mode: 0o700 });
        process.env.PATH = folder + delimiter + env.PATH;
    }
    return { install, layout };
}
