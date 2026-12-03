import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { until } from './worker.js';

/** A tool command that leaves a responding descendant in its worker's Windows job. */
export async function windowsJobProbe(t) {
    const scratch = mkdtempSync(join(tmpdir(), 'simplex job probe '));
    const server = createServer();
    let leaf;
    server.once('connection', socket => {
        leaf = socket;
        socket.on('error', error => assert.equal(error.code, 'ECONNRESET'));
    });
    t.after(() => {
        leaf?.destroy();
        server.close();
        rmSync(scratch, { recursive: true, force: true });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const script = join(scratch, 'echo.cjs');
    writeFileSync(script, `
        if (process.argv[2] === 'leaf') {
            const socket = require('node:net').connect(${server.address().port}, '127.0.0.1');
            socket.on('data', bytes => socket.write(bytes));
            const timer = setTimeout(() => socket.destroy(), 90000);
            socket.on('close', () => clearTimeout(timer));
        } else {
            require('node:child_process').spawn(process.execPath, [__filename, 'leaf'],
                { stdio: 'ignore', detached: true, windowsHide: true }).unref();
        }`);
    const quote = value => "'" + value.replaceAll("'", "''") + "'";
    return {
        command: '& ' + quote(process.execPath) + ' ' + quote(script),
        async expectAlive() {
            await until(() => leaf, { timeout: 20000, label: 'child job probe connection' });
            const reply = once(leaf, 'data', { signal: AbortSignal.timeout(5000) });
            leaf.write('still alive');
            assert.equal((await reply)[0].toString(), 'still alive');
        },
        expectClosed: () => until(() => leaf?.destroyed, { label: 'child job probe disconnect' }),
    };
}
