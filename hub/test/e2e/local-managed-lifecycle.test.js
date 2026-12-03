/** The local Hub owns configuration, process supervision and target-side storage. */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { renderWorkerConfig } from '../../src/launch/config-render.ts';
import { readManagedSession } from '../../src/launch/managed-sessions.ts';
import { normalizeSpec } from '../../src/launch/spec.ts';
import { WORKER_BIN, e2eSkip, startE2eHub } from '../helpers/e2e.js';
import { connectWorker, until } from '../helpers/worker.js';

// Exercise the declarations shipped with the test worker, including when the
// developer's environment points individual schema roots at a different tree.
const workerEnv = Object.fromEntries(Object.keys(process.env)
    .filter(name => /^SIMPLEX_.*_SCHEMA_DIR$/i.test(name)).map(name => [name, '']));

test('a default SQLite API session rejects drive-dependent launcher cwd before binding storage',
    { skip: process.platform !== 'win32' || e2eSkip }, async () => {
        const { hub, base, config } = await startE2eHub({ launcher: { cwd: '\\work' },
            worker: { persistence: { backend: 'sqlite' } } });
        try {
            const created = await fetch(base + '/api/sessions', { method: 'POST',
                headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session: 'ambiguous' }) });
            assert.equal(created.status, 201);
            const started = await fetch(base + '/api/sessions/ambiguous/start', { method: 'POST' });
            assert.equal(started.status, 409);
            assert.match((await started.json()).error, /launcher\.cwd.*fully qualified/);
            assert.equal(readManagedSession(config, 'ambiguous'), null);
        } finally { await hub.stop(); }
    });

test('Hub runs, inspects, resumes and removes a local managed worker', { skip: e2eSkip, timeout: 90000 }, async t => {
    const scratch = mkdtempSync(join(tmpdir(), 'simplex local Hub '));
    t.after(() => rmSync(scratch, { recursive: true, force: true }));
    const bin = join(scratch, 'worker installation 猫');
    symlinkSync(dirname(WORKER_BIN), bin, process.platform === 'win32' ? 'junction' : 'dir');
    const executable = join(bin, process.platform === 'win32' ? 'simplex.exe' : 'simplex');
    const toolCommand = process.platform === 'win32'
        ? "[Console]::WriteLine('hub-tool-' + [Guid]::NewGuid().ToString())"
        : "printf 'hub-tool-'; cat /proc/sys/kernel/random/uuid";
    const ctx = await startE2eHub({ dataDir: join(scratch, 'hub data'), mock: { toolCommand } });
    let panel;
    try {
        const id = 'local-managed', route = `/api/sessions/${id}`;
        const api = async (path, method = 'GET', body) => {
            const response = await fetch(ctx.base + path, { method,
                headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
            const value = await response.json();
            assert.ok(response.ok, JSON.stringify(value));
            return value;
        };
        const spec = normalizeSpec(ctx.config, { provider: 'mock', model: 'mock-auto', modalityAssistProvider: null,
            persistence: { enabled: true, backend: 'sqlite' } });
        const document = renderWorkerConfig({ config: ctx.config, sessionId: id, spec,
            endpoints: ctx.hub.supervisor.endpointsFor(id, 'before-prepare'), mock: { baseUrl: ctx.hub.mock.baseUrl } });
        // A valid source above the Windows command-line limit must survive both
        // prepare on start and the reconciliation prepare during deletion.
        const yaml = '# ' + '🐈'.repeat(48000) + '\n' + JSON.stringify(document);
        await api('/api/configurations/worker/offline', 'PUT', { text: yaml, revision: null });
        const local = await api('/api/configurations/launch/local');
        const launch = { management: { target: { kind: 'local' }, root: join(scratch, 'worker allocations'),
            executable, cwd: scratch, env: workerEnv } };
        await api('/api/configurations/launch/local', 'PUT', { text: JSON.stringify(launch), revision: local.revision });
        await api('/api/sessions', 'POST', { session: id, spec: { launchConfig: 'local', workerConfig: 'offline' } });
        const session = ctx.hub.registry.require(id);
        panel = await connectWorker(ctx.wsBase + '/panel/ws');
        panel.send({ v: 1, type: 'subscribe', session: id });
        await panel.waitFor(m => m.type === 'subscribed');
        const start = async previous => {
            const result = await api(route + '/start', 'POST', {});
            assert.equal(result.ok, true, result.error);
            const { envelope } = await panel.waitFor(m => m.type === 'event' && m.envelope.event === 'ready'
                && m.envelope.session_id === id && m.envelope.worker_id !== previous,
            { label: 'new worker ready', timeout: 15000 });
            assert.ok(envelope.worker_id);
            assert.equal(session.process.command, executable);
            return envelope.worker_id;
        };
        const stop = async () => {
            const result = await api(route + '/stop', 'POST', {});
            assert.equal(result.ok, true, result.error);
            assert.equal(result.how, 'shutdown-signal');
            await until(() => !session.connected);
        };
        const first = await start(null);
        const input = request => panel.send({ v: 1, type: 'input', session: id, request_id: request,
            content: [{ type: 'text', modality: 'text', raw: request }] });
        const finished = async request => {
            const { envelope } = await panel.waitFor(m => m.type === 'event' && m.envelope.event === 'run_finished'
                && m.envelope.request_id === request, { timeout: 20000 });
            assert.equal(envelope.data.status, 'completed');
            assert.equal(envelope.data.durable, true);
        };
        input('first');
        const { confirmation } = await panel.waitFor(m => m.type === 'confirmation' && m.open, { timeout: 15000 });
        assert.equal(confirmation.call.name, 'run_command');
        panel.send({ v: 1, type: 'confirmation', session: id,
            confirmation_id: confirmation.confirmation_id, decision: 'approved' });
        await finished('first');
        const exchange = ctx.hub.mock.requests.at(-1).messages.slice(-2);
        const [assistant, tool] = exchange;
        assert.equal(assistant.role, 'assistant');
        assert.equal(tool.role, 'tool');
        assert.equal(assistant.tool_calls[0].id, tool.tool_call_id);
        const token = tool.content.match(/hub-tool-[0-9a-f-]{36}/)?.[0];
        assert.ok(token, tool.content);
        const before = await api(route + '/snapshot');
        assert.equal(before.backend, 'sqlite');
        assert.equal(before.state.meta.session_id, id);
        const [turn] = before.state.turns;
        const resultsOnDisk = turn.agent_loop_step.flatMap(step => step.invoke_returns ?? []);
        assert.equal(resultsOnDisk.length, 1);
        const stored = resultsOnDisk[0].invoke_return;
        assert.equal(stored.query.id, tool.tool_call_id);
        assert.ok(stored.output.raw.includes(token));
        const allocation = dirname(dirname(ctx.hub.supervisor.configPathFor(id)));
        assert.ok(existsSync(join(allocation, 'state', 'state.sqlite3')));
        await stop();
        await start(first);
        const offset = ctx.hub.mock.requests.length;
        input('resumed');
        await finished('resumed');
        const messages = ctx.hub.mock.requests[offset].messages;
        assert.equal(messages.at(-1).role, 'user');
        assert.match(JSON.stringify(messages.at(-1).content), /resumed/);
        const results = messages.filter(m => m.role === 'tool');
        assert.deepEqual(results, [tool]);
        const index = messages.indexOf(results[0]);
        assert.deepEqual(messages.slice(index - 1, index + 1), exchange);
        await stop();
        await api(route, 'DELETE');
        assert.equal(existsSync(allocation), false);

        // Reconcile an allocation left removing=true by an earlier failed
        // dispatch. Only the target executable becomes available on retry.
        const unavailable = join(scratch, 'restored installation');
        launch.management.executable = join(unavailable, process.platform === 'win32' ? 'simplex.exe' : 'simplex');
        await api('/api/configurations/launch/restore', 'PUT', { text: JSON.stringify(launch), revision: null });
        await api('/api/sessions', 'POST', { session: 'retry-remove', spec: { launchConfig: 'restore', workerConfig: 'offline' } });
        const retryRoute = '/api/sessions/retry-remove';
        assert.equal((await fetch(ctx.base + retryRoute + '/start', { method: 'POST' })).status, 409);
        assert.equal((await fetch(ctx.base + retryRoute, { method: 'DELETE' })).status, 500);
        const pending = readManagedSession(ctx.config, 'retry-remove');
        assert.equal(pending.removing, true);
        assert.equal(pending.configuration, yaml);
        symlinkSync(dirname(WORKER_BIN), unavailable, process.platform === 'win32' ? 'junction' : 'dir');
        await api(retryRoute, 'DELETE');
        assert.equal(readManagedSession(ctx.config, 'retry-remove'), null);
        assert.equal(existsSync(pending.reference.directory), false);
    } finally {
        await panel?.close();
        await ctx.hub.stop();
    }
});

test('local startup failure, unexpected exit and stop timeout release the managed allocation',
    { skip: e2eSkip, timeout: 90000 }, async t => {
        const scratch = mkdtempSync(join(tmpdir(), 'simplex Hub recovery '));
        t.after(() => rmSync(scratch, { recursive: true, force: true }));
        const { hub, config } = await startE2eHub({ dataDir: join(scratch, 'hub'), worker: {
            persistence: { enabled: true, backend: 'sqlite' }, stopTimeoutMs: 5000,
        } });
        try {
            const spec = { provider: 'mock', model: 'mock-text', modalityAssistProvider: null, env: workerEnv };
            const session = hub.registry.create('recovery', spec);
            const saved = () => readManagedSession(config, session.id);
            // The executable starts, then reports invalid arguments before it
            // can connect. Completion must settle even that short-lived dispatch.
            await hub.supervisor.start(session, { ...spec, extraArgs: ['--invalid-fixture-option'] });
            await until(() => session.process?.state === 'failed', { label: 'startup failure' });
            assert.notEqual(session.process.exitCode, 0);
            const allocation = saved().reference;
            const start = async () => {
                const result = await hub.supervisor.start(session, { ...spec, extraArgs: [] });
                assert.equal(result.ok, true, result.error);
                await until(() => session.connected && session.identity.state === 'live', { timeout: 15000 });
                assert.deepEqual(saved().reference, allocation);
            };
            assert.equal(saved().lifecycle.dispatch, 'completed');
            await start();
            assert.ok(process.kill(session.process.pid, 'SIGKILL'));
            await until(() => !session.connected && session.process.state === 'failed');
            assert.equal(saved().lifecycle.dispatch, 'completed');
            await start();
            // Drop only this shutdown frame. The genuine worker keeps its
            // lease while the supervisor waits out the protocol deadline.
            let shutdownRequests = 0;
            session.connection.requestShutdown = () => { ++shutdownRequests; return { ok: true }; };
            const stop = await hub.supervisor.stop(session, { timeoutMs: 50, processGroup: true });
            assert.equal(shutdownRequests, 1);
            assert.ok(stop.ok && stop.forced, JSON.stringify(stop));
            assert.equal(session.process.state, 'exited');
            assert.equal(saved().lifecycle.dispatch, 'completed');
            await until(() => !session.connected);
            await start();
            assert.equal((await hub.supervisor.stop(session)).how, 'shutdown-signal');
        } finally { await hub.stop(); }
    });
