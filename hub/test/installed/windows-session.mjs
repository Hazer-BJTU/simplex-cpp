/** Drive an independently installed npm Hub and Windows worker over their public interfaces. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile, writeFile } from 'node:fs/promises';
import { createServer as httpsServer } from 'node:https';
import { createServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { connectWorker, until } from '../helpers/worker.js';

const [installed, worker, scratch, cert, key] = process.argv.slice(2).map(p => resolve(p));
const { MockProvider } = await import(pathToFileURL(join(installed, 'dist/src/mock/provider.js')));
const model = new MockProvider({ log: console });
const calls = new Map();
model.scenarioDelta = (_scenario, body) => {
    const last = body.messages.at(-1);
    const message = Array.isArray(last.content) ? last.content.map(part => part.text).join('') : last.content;
    const call = last.role === 'user' && calls.get(message);
    return call ? { toolCall: { index: 0, id: 'call-' + message, type: 'function',
        function: { name: call.name, arguments: JSON.stringify(call.args) } } } : { text: 'completed' };
};
const server = httpsServer({ cert: await readFile(cert), key: await readFile(key) },
    (req, res) => model.handle(req, res).catch(error => { res.destroy(error); }));
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const reserve = createServer();
reserve.listen(0, '127.0.0.1');
await once(reserve, 'listening');
const port = reserve.address().port;
await new Promise(resolveClose => reserve.close(resolveClose));
const config = join(scratch, 'hub.jsonc');
await writeFile(config, JSON.stringify({
    listen: { host: '127.0.0.1', port }, toolRequests: { port: 0 }, dataDir: join(scratch, 'hub data'),
    worker: { bin: worker, persistence: { backend: 'sqlite' } },
}));
const hub = spawn(process.execPath, [join(installed, 'dist/bin/simplex-hub.js'), '--config', config],
    { cwd: scratch, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
const exited = once(hub, 'exit');
let log = '';
for (const stream of [hub.stdout, hub.stderr]) stream.on('data', bytes => { log = (log + bytes).slice(-16000); });
const base = 'http://127.0.0.1:' + port;
const id = 'installed-session', route = '/api/sessions/' + id;
async function api(path, method = 'GET', data) {
    const response = await fetch(base + path, { method, headers: { 'content-type': 'application/json' },
        body: data === undefined ? undefined : JSON.stringify(data), signal: AbortSignal.timeout(30000) });
    const reply = await response.json();
    assert.ok(response.ok, JSON.stringify(reply));
    return reply;
}
let panel;
let created = false;
try {
    await until(async () => {
        if (hub.exitCode !== null) throw new Error('Hub exited: ' + log);
        try { return (await fetch(base + '/api/meta')).ok; } catch { return false; }
    }, { timeout: 20000, label: 'installed Hub starts' });
    const document = {
        plugins: { extensions: { tools: { enable: [{ name: 'noop_toolset' }] }, loop_hooks: { enable: [{ name: 'noop_hook' }] } } },
        tools: { intrinsic: ['process'] }, driver_model: 'fixture',
        providers: { fixture: { plugin: 'deepseek', model: 'package-test', retry: { max_attempts: 0 },
            endpoint: { base_url: 'https://127.0.0.1:' + server.address().port, auth: { scheme: 'none' } } } },
        client: { endpoint: '{{hub.events_endpoint}}' }, security: { confirmation: { endpoint: '{{hub.confirm_endpoint}}' } },
        persistence: { enabled: true, backend: 'sqlite', restore: 'if_present' },
    };
    const launch = { management: { target: { kind: 'local' }, root: join(scratch, 'allocations'), cwd: scratch,
        executable: join(dirname(worker), 'simplex.exe'), env: {} } };
    await api('/api/configurations/worker/installed', 'PUT', { text: JSON.stringify(document), revision: null });
    await api('/api/configurations/launch/installed', 'PUT', { text: JSON.stringify(launch), revision: null });
    await api('/api/sessions', 'POST', { session: id, spec: { workerConfig: 'installed', launchConfig: 'installed' } });
    created = true;
    panel = await connectWorker(base.replace('http:', 'ws:') + '/panel/ws');
    panel.send({ v: 1, type: 'subscribe', session: id });
    await panel.waitFor(m => m.type === 'subscribed');
    async function start(previous) {
        const result = await api(route + '/start', 'POST');
        assert.ok(result.ok, result.error);
        return until(async () => {
            const { session } = await api(route);
            return session.connected && session.identity.state === 'live' && session.identity.worker_id !== previous
                && session.identity.worker_id;
        }, { timeout: 20000, label: 'native worker identity' });
    }
    async function turn(request, name, args, confirm = false) {
        if (name) calls.set(request, { name, args });
        panel.send({ v: 1, type: 'input', session: id, request_id: request,
            content: [{ type: 'text', modality: 'text', raw: request }] });
        if (confirm) {
            const { confirmation } = await panel.waitFor(m => m.type === 'confirmation' && m.open && m.confirmation.verified
                && m.confirmation.call.id === 'call-' + request, { timeout: 20000, label: name + ' confirmation' });
            assert.equal(confirmation.call.name, name);
            panel.send({ v: 1, type: 'confirmation', session: id,
                confirmation_id: confirmation.confirmation_id, decision: 'approved' });
        }
        const { envelope } = await panel.waitFor(m => m.type === 'event' && m.envelope.event === 'run_finished'
            && m.envelope.request_id === request, { timeout: 30000, label: request });
        assert.equal(envelope.data.status, 'completed', JSON.stringify(envelope.data));
        assert.equal(envelope.data.durable, true);
        if (!name) return;
        const result = panel.messages.find(m => m.type === 'event' && m.envelope.event === 'tool_results'
            && m.envelope.request_id === request)?.envelope.data[0].invoke_return;
        assert.ok(result && !result.extras?.error, JSON.stringify(result));
        assert.equal(result.query.id, 'call-' + request);
        return result.output.raw;
    }
    const original = await start();
    assert.equal(await turn('plugin', 'noop_probe', {}), 'noop');
    const pipe = await turn('pipe', 'spawn_process', { executable: process.execPath, tty: false,
        arguments: ['-e', "if ([process.stdin,process.stdout,process.stderr].some(s=>s.isTTY)) process.exit(2); console.log('pipe-'+require('node:crypto').randomUUID())"],
        expected_runtime_milliseconds: 5000 }, true);
    const marker = pipe.match(/pipe-[0-9a-f-]{36}/)?.[0];
    assert.ok(marker, pipe);
    const terminalChild = `
        if (![process.stdin, process.stdout, process.stderr].every(s => s.isTTY)) process.exit(2);
        const lines = require('node:readline').createInterface({input: process.stdin, terminal: false});
        lines.once('line', line => { console.log('reply-' + line); console.error('merged-stderr'); lines.close(); });
    `;
    const opened = await turn('terminal', 'spawn_process', { executable: process.execPath,
        arguments: ['-e', terminalChild], tty: true, expected_runtime_milliseconds: 0, auto_release: false }, true);
    assert.match(opened, /\[\[tty\]\]: true/);
    const sessionId = opened.match(/\[\[session_id\]\]: (\S+)/)?.[1];
    assert.ok(sessionId, opened);
    const sent = await turn('send', 'send_process', { session_id: sessionId, input: 'terminal-猫\r' }, true);
    assert.match(sent, /\[\[input_admission\]\]: accepted/);
    const done = await turn('poll', 'poll_process', { session_ids: [sessionId], wait_timeout_milliseconds: 10000 });
    assert.match(done, /\[\[output_complete\]\]: true/);
    const output = await turn('read', 'read_process', { session_id: sessionId, full: true, release: true });
    assert.match(output, /reply-terminal-猫/);
    assert.match(output, /merged-stderr/);
    assert.match(output, /\[\[exit_code\]\]: 0/);
    const before = await api(route + '/snapshot');
    assert.equal(before.backend, 'sqlite');
    assert.ok(JSON.stringify(before.state.turns).includes(marker));
    assert.equal((await api(route + '/stop', 'POST')).ok, true);
    const resumed = await start(original);
    const offset = model.requests.length;
    await turn('resumed');
    const history = model.requests[offset].messages;
    const index = history.findIndex(m => m.role === 'tool' && m.tool_call_id === 'call-pipe');
    assert.ok(index > 0 && history[index].content.includes(marker));
    assert.equal(history[index - 1].tool_calls[0].id, history[index].tool_call_id);
    assert.equal((await api(route + '/stop', 'POST')).ok, true);
    await api(route, 'DELETE');
    created = false;
    const result = { backend: before.backend, original, resumed, pipe: marker, terminal: 'reply-terminal-猫',
        plugin: 'noop_probe', provider: 'HTTPS loopback', removed: true };
    await writeFile(join(scratch, 'session-result.json'), JSON.stringify(result));
    console.log(JSON.stringify(result));
} catch (error) {
    console.error(log);
    if (created) {
        try { console.error(JSON.stringify(await api(route + '/logs'))); } catch { }
    }
    throw error;
} finally {
    if (created) try { await api(route + '/stop', 'POST'); } catch { }
    await panel?.close();
    if (hub.exitCode === null && hub.signalCode === null) hub.kill();
    await exited;
    server.closeAllConnections();
    await new Promise(resolveClose => server.close(resolveClose));
}
