/**
 * @file end-to-end runs against the real `simplex_worker` binary.
 *
 * These are the only tests that exercise the C++ worker: everything else uses a
 * stand-in process. They need a built tree (`build/bin/simplex_worker` plus its
 * plugins and prompts) and are skipped without one. No API key is required —
 * the hub's offline mock provider supplies the model.
 *
 * Run with `npm run test:e2e` (or `SIMPLEX_WORKER_BIN=/path/to/simplex_worker`).
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { hubRoot, loadConfig } from '../../src/config.ts';
import { parseArguments } from '../../bin/simplex-hub.ts';
import { persistenceRoot, sessionDir } from '../../src/launch/config-render.ts';
import { isSameProcess } from '../../src/launch/supervisor.ts';
import { WORKER_BIN, e2eSkip, startE2eHub } from '../helpers/e2e.js';
import { connectWorker, until } from '../helpers/worker.js';
import { boundedHistoryPages, HISTORY_PAGE_MAX_BYTES,
    HISTORY_EVENT_MAX_BYTES, HISTORY_PANEL_MAX_BYTES } from '../helpers/history.ts';
import { contractValidator, validateWorkerEvent } from '../helpers/worker-contract.js';
import { parseHistoryPage } from '../../web/src/state/history.ts';

const skip = e2eSkip;

/** Fetch JSON from a hub base URL. */
async function api(base, path, options = {}) {
    const response = await fetch(`${base}${path}`, {
        ...options,
        headers: { 'Content-Type': 'application/json', ...(options.headers ?? {}) },
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
}

/** An unused loopback port. */
function freePort() {
    return new Promise((resolve, reject) => {
        const server = createServer();
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const { port } = server.address();
            server.close(() => resolve(port));
        });
    });
}

/** Start a hub as a child process and wait until it answers. */
async function startHubProcess({ port, dataDir, backend, mockPort, toolsPort }) {
    mkdirSync(dataDir, { recursive: true });
    const configPath = join(dataDir, 'hub-test.json');
    writeFileSync(configPath, JSON.stringify({ worker: { persistence: { backend } },
        mock: { enabled: true, listen: '127.0.0.1:' + mockPort }, toolRequests: { port: toolsPort } }));
    const args = [
        process.env.SIMPLEX_E2E_HUB_CLI || join(hubRoot, 'bin', 'simplex-hub.ts'),
        '--config', configPath,
        '--listen', `127.0.0.1:${port}`,
        '--data-dir', dataDir,
        '--worker-bin', WORKER_BIN,
        '--log-level', 'info',
    ];
    const { overrides, run } = parseArguments(args.slice(1));
    const { config } = loadConfig({ file: run.config, overrides });
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^SIMPLEX_.*_SCHEMA_DIR$/i.test(key)));
    const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'], env, windowsHide: true });
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { output += chunk; });
    const base = `http://127.0.0.1:${port}`;
    await until(async () => {
        try {
            const response = await fetch(`${base}/api/meta`);
            return response.ok;
        } catch {
            return false;
        }
    }, { timeout: 15000, label: 'hub to start' }).catch((error) => {
        throw new Error(`${error.message}\nhub output:\n${output}`);
    });
    return { child, base, config, output: () => output };
}

/** Wait for a hub started as a child to exit. */
function waitForExit(child, timeoutMs = 10000) {
    return Promise.race([
        new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal }))),
        new Promise((resolve) => {
            const timer = setTimeout(() => resolve(null), timeoutMs);
            timer.unref?.();
        }),
    ]);
}

describe('end to end with the real worker', { skip }, () => {
    it('rejects queue overflow while a model request is pending and still accepts cancellation', { timeout: 60000 }, async () => {
        const ctx = await startE2eHub({
            worker: { bin: WORKER_BIN, threads: 2, payloadCapacity: 1, signalCapacity: 16,
                stopTimeoutMs: 20000 },
            mock: { enabled: true, slowMs: 10000 },
        });
        const panel = await connectWorker(`${ctx.wsBase}/panel/ws`);
        try {
            const created = await api(ctx.base, '/api/sessions', {
                method: 'POST', body: { session: 'e2e-overflow',
                    spec: { provider: 'mock', model: 'mock-slow' } },
            });
            assert.equal(created.status, 201);
            const started = await api(ctx.base, '/api/sessions/e2e-overflow/start', { method: 'POST' });
            assert.equal(started.body.ok, true, started.body.error);
            const session = ctx.hub.registry.get('e2e-overflow');
            await until(() => session.connected && session.workerCapabilities,
                { timeout: 20000, label: 'worker ready' });
            panel.send({ v: 1, type: 'subscribe', session: session.id });
            await panel.waitFor((message) => message.type === 'subscribed');
            const sendInput = (requestId) => panel.send({ v: 1, type: 'input', session: session.id,
                request_id: requestId,
                content: [{ type: 'text', modality: 'text', raw: requestId }] });
            sendInput('active');
            const active = await panel.waitFor((message) => message.type === 'event'
                && message.envelope.event === 'run_started', { timeout: 20000 });
            await until(() => ctx.hub.mock.requests.length === 1,
                { timeout: 5000, label: 'suspended model request' });
            sendInput('queued');
            sendInput('discarded');
            const rejection = await panel.waitFor((message) => message.type === 'event'
                && message.envelope.event === 'input_rejected', { timeout: 5000 });
            assert.equal(rejection.envelope.request_id, 'discarded');
            assert.equal(rejection.envelope.run_id, '');
            assert.equal(rejection.envelope.data.code, 'payload_queue_full');
            assert.equal(rejection.envelope.data.operation, 'message');
            assert.match(rejection.envelope.data.message, /finish, then retry/);
            assert.equal(session.requests.get('discarded').state, 'rejected');
            assert.equal(session.requests.get('active').state, 'admitted');
            assert.equal(ctx.hub.mock.requests.length, 1);
            panel.send({ v: 1, type: 'signal', session: session.id,
                operation: 'cancel', run_id: active.envelope.run_id });
            const finished = await panel.waitFor((message) => message.type === 'event'
                && message.envelope.event === 'run_finished' && message.envelope.request_id === 'active',
            { timeout: 5000 });
            assert.equal(finished.envelope.data.status, 'cancelled');
            await panel.waitFor((message) => message.type === 'event'
                && message.envelope.event === 'input_admitted' && message.envelope.request_id === 'queued',
            { timeout: 5000 });
            const stopped = await api(ctx.base, `/api/sessions/${session.id}/stop`, { method: 'POST' });
            assert.equal(stopped.body.ok, true, stopped.body.error);
            const snapshot = JSON.parse(readFileSync(join(sessionDir(ctx.config, session.id),
                'state/state.json'), 'utf8'));
            assert.deepEqual(snapshot.turns.map((turn) => turn.user_input.content[0].raw), ['active', 'queued']);
            assert.equal(panel.messages.some((message) => message.type === 'event'
                && message.envelope.event === 'input_admitted' && message.envelope.request_id === 'discarded'), false);
        } finally {
            await panel.close();
            await ctx.hub.stop();
        }
    });

    it('restores escaped history and pages complete bounded frames without model requests', async () => {
        const ctx = await startE2eHub();
        const panel = await connectWorker(`${ctx.wsBase}/panel/ws`);
        try {
            const id = 'e2e-bounded-history';
            const created = await api(ctx.base, '/api/sessions', {
                method: 'POST', body: { session: id, spec: { provider: 'mock', model: 'mock-text' } },
            });
            assert.equal(created.status, 201);
            // Seed only this test's snapshot before starting its worker. Merge
            // display fragments into ordinary AgentInputState turns first.
            const turns = [];
            for (const page of boundedHistoryPages()) {
                for (const turn of page.turns) {
                    turns[turn.index] ??= { user_input: { type: 'user_input', role: 'user',
                        content: turn.user }, agent_loop_step: [] };
                    for (const step of turn.steps) {
                        turns[turn.index].agent_loop_step.push({ model_response: {
                            type: 'model_response', role: 'assistant',
                            content: step.content, reasoning: step.reasoning,
                        } });
                    }
                }
            }
            const stateDirectory = join(sessionDir(ctx.config, id), 'state');
            mkdirSync(stateDirectory, { recursive: true });
            writeFileSync(join(stateDirectory, 'state.json'), JSON.stringify({
                meta: { schema_version: 1, session_id: id, status: 'active',
                    created_at: '2026-10-04T00:00:00Z', updated_at: '2026-10-04T00:00:00Z' },
                system_prompt: { heading_level: 2, sections: [] }, tools: [], turns,
            }));
            const started = await api(ctx.base, `/api/sessions/${id}/start`, { method: 'POST' });
            assert.equal(started.body.ok, true, started.body.error);
            const session = ctx.hub.registry.get(id);
            await until(() => session.connected && session.workerCapabilities?.names.includes('session-history'),
                { timeout: 20000, label: 'history capability' });
            panel.send({ v: 1, type: 'subscribe', session: id });
            await panel.waitFor((message) => message.type === 'subscribed'
                && message.session.session_id === id);
            const seenSteps = [];
            const seenUsers = new Map();
            let start = 0;
            let step = 0;
            let revision = null;
            let pages = 0;
            do {
                assert.ok(pages < 10, 'history cursor stalled');
                const requestId = String(pages) + '\u0004'.repeat(127);
                panel.send({ v: 1, type: 'history', session: id,
                    request_id: requestId, start, step, limit: 10 });
                const reply = await panel.waitFor((message) => message.type === 'event'
                    && message.envelope.event === 'history'
                    && message.envelope.data.request_id === requestId, { timeout: 10000 });
                assert.ok(Buffer.byteLength(JSON.stringify(reply), 'utf8') <= HISTORY_PANEL_MAX_BYTES);
                assert.ok(Buffer.byteLength(JSON.stringify(reply.envelope.raw), 'utf8') <= HISTORY_EVENT_MAX_BYTES);
                const page = parseHistoryPage(reply.envelope.data);
                assert.ok(page, 'real worker page violates panel cursor validation');
                assert.ok(Buffer.byteLength(JSON.stringify(page), 'utf8') <= HISTORY_PAGE_MAX_BYTES);
                revision ??= page.revision;
                assert.equal(page.revision, revision);
                for (const turn of page.turns) {
                    seenUsers.set(turn.index, turn.user);
                    for (const response of turn.steps) seenSteps.push([turn.index, response.index]);
                }
                assert.ok(page.next > start || page.next === start && page.next_step > step);
                start = page.next;
                step = page.next_step;
                pages += 1;
            } while (start < turns.length || step > 0);
            assert.equal(pages, 4);
            assert.deepEqual([...seenUsers.keys()], [0, 1, 2, 3]);
            for (const [index, content] of seenUsers) assert.deepEqual(content, turns[index].user_input.content);
            assert.deepEqual(seenSteps, [[2, 0], [2, 1]]);
            assert.equal(ctx.hub.mock.requests.length, 0);
            assert.equal(panel.closed, null);
        } finally {
            await panel.close();
            await ctx.hub.stop();
        }
    });

    it('compacts through the hub and preserves committed success on optional cleanup failure', { timeout: 180000 }, async () => {
        const ctx = await startE2eHub();
        ctx.config.worker.memoryRetention = { maxArchives: 1 };
        const panel = await connectWorker(`${ctx.wsBase}/panel/ws`);
        try {
            const created = await api(ctx.base, '/api/sessions', {
                method: 'POST',
                body: { session: 'e2e-compact', spec: { provider: 'mock', model: 'mock-text' } },
            });
            assert.equal(created.status, 201);
            const started = await api(ctx.base, '/api/sessions/e2e-compact/start', { method: 'POST' });
            assert.equal(started.body.ok, true, started.body.error);
            const session = ctx.hub.registry.get('e2e-compact');
            await until(() => session.connected && session.workerCapabilities?.names.includes('context-compact'),
                { timeout: 60000, label: 'compact capability' });
            panel.send({ v: 1, type: 'subscribe', session: session.id });
            await panel.waitFor((message) => message.type === 'subscribed');
            let previousArchive = null;
            for (let index = 0; index < 3; index += 1) {
                if (index === 2) {
                    // An operator-selected symlink remains usable for export,
                    // but cleanup refuses it. A committed summary must still
                    // be reported as successful when optional cleanup fails.
                    const root = sessionDir(ctx.config, session.id);
                    renameSync(join(root, 'memory'), join(root, 'memory-kept'));
                    symlinkSync('memory-kept', join(root, 'memory'), 'dir');
                }
                const messageId = `message-${index}`;
                panel.send({ v: 1, type: 'input', session: session.id, request_id: messageId,
                    content: [{ type: 'text', raw: 'A detailed historical note. '.repeat(2000), modality: 'text' }] });
                const ordinary = await panel.waitFor((message) => message.type === 'event'
                    && message.envelope.event === 'run_finished'
                    && message.envelope.request_id === messageId, { timeout: 60000 });
                assert.equal(ordinary.envelope.data.status, 'completed');
                const compactId = `compact-${index}`;
                panel.send({ v: 1, type: 'input', session: session.id,
                    request_id: compactId, operation: 'compact' });
                const compact = await panel.waitFor((message) => message.type === 'event'
                    && message.envelope.event === 'compact_finished'
                    && message.envelope.request_id === compactId, { timeout: 60000 });
                const result = compact.envelope.data;
                const summaryFile = join(sessionDir(ctx.config, session.id), 'memory.md');
                // Even a short summary carries the retrieval pointer on the wire;
                // the stable file contains only the complete model output.
                assert.equal(result.summary, `Complete summary: ${summaryFile}\n`
                    + 'Use reading tools for details omitted below.\n\nmock response');
                assert.equal(readFileSync(summaryFile, 'utf8'), 'mock response');
                assert.equal(result.durable, true);
                assert.equal(result.removed_turns, 1);
                if (index === 2) {
                    assert.match(result.archive_cleanup_error, /ordinary archive root/);
                } else {
                    assert.equal(result.archive_cleanup.removed_archives, index);
                }
                assert.ok(existsSync(result.memory_file));
                if (previousArchive) assert.equal(existsSync(previousArchive), index === 2);
                previousArchive = result.memory_file;
                const finished = await panel.waitFor((message) => message.type === 'event'
                    && message.envelope.event === 'run_finished'
                    && message.envelope.request_id === compactId, { timeout: 60000 });
                assert.equal(finished.envelope.data.status, 'completed');
                const snapshot = JSON.parse(readFileSync(join(sessionDir(ctx.config, session.id),
                    'state/state.json'), 'utf8'));
                assert.deepEqual(snapshot.turns, []);
                const memory = snapshot.system_prompt.sections.find(section => section.name === 'memory.runtime');
                assert.ok(memory?.text.includes(result.summary), 'injected memory must retain the delivered preview');
                panel.send({ v: 1, type: 'history', session: session.id, request_id: `history-${index}` });
                const history = await panel.waitFor((message) => message.type === 'event'
                    && message.envelope.event === 'history'
                    && message.envelope.data.request_id === `history-${index}`, { timeout: 30000 });
                assert.equal(history.envelope.data.total, 0);
            }
        } finally {
            await panel.close();
            await ctx.hub.stop();
        }
    });

    it('cancels a pending confirmation without executing the command', { timeout: 180000 }, async () => {
        const ctx = await startE2eHub();
        const panel = await connectWorker(`${ctx.wsBase}/panel/ws`);
        try {
            const created = await api(ctx.base, '/api/sessions', {
                method: 'POST',
                body: { session: 'e2e-cancel', spec: { provider: 'mock', model: 'mock-auto' } },
            });
            assert.equal(created.status, 201, JSON.stringify(created.body));
            const started = await api(ctx.base, '/api/sessions/e2e-cancel/start', { method: 'POST' });
            assert.equal(started.body.ok, true, started.body.error);
            const session = ctx.hub.registry.get('e2e-cancel');
            await until(() => session.connected && session.identity.state === 'live',
                { timeout: 60000, label: 'the worker to connect' });
            panel.send({ v: 1, type: 'subscribe', session: 'e2e-cancel' });
            await panel.waitFor((message) => message.type === 'subscribed', { timeout: 10000 });
            panel.send({
                v: 1, type: 'input', session: 'e2e-cancel',
                content: [{ type: 'text', raw: 'Run the fixture command', modality: 'text' }],
            });
            await panel.waitFor((message) => message.type === 'accepted'
                && message.action === 'input', { timeout: 10000 });
            const opened = await panel.waitFor(
                (message) => message.type === 'confirmation' && message.open === true,
                { timeout: 60000, label: 'pending confirmation' });
            assert.equal(opened.confirmation.call.name, 'run_command');
            const marker = join(sessionDir(ctx.config, 'e2e-cancel'), 'mock-tool-marker.txt');
            assert.equal(existsSync(marker), false);

            // Confirmation and event sockets are independent; the prompt can
            // arrive before the hub has observed the current run ID.
            panel.send({ v: 1, type: 'signal', session: 'e2e-cancel', operation: 'cancel',
                run_id: opened.confirmation.run_id });
            await panel.waitFor((message) => message.type === 'accepted'
                && message.action === 'signal' && message.operation === 'cancel');
            const finished = await panel.waitFor(
                (message) => message.type === 'event' && message.envelope.event === 'run_finished',
                { timeout: 90000, label: 'cancelled run' });
            assert.equal(finished.envelope.data.status, 'cancelled');
            await panel.waitFor((message) => message.type === 'confirmation'
                && message.open === false, { timeout: 30000, label: 'retired confirmation' });
            assert.equal(existsSync(marker), false, 'cancelled command executed');
        } finally {
            await panel.close();
            await ctx.hub.stop();
        }
    });

    it('runs a tool call, asks for confirmation, and completes', { timeout: 180000 }, async () => {
        const ctx = await startE2eHub();
        const panel = await connectWorker(`${ctx.wsBase}/panel/ws`);
        try {
            const created = await api(ctx.base, '/api/sessions', {
                method: 'POST',
                body: { session: 'e2e-live', spec: { provider: 'mock', model: 'mock-auto' } },
            });
            assert.equal(created.status, 201, JSON.stringify(created.body));

            const started = await api(ctx.base, '/api/sessions/e2e-live/start', { method: 'POST' });
            assert.equal(started.body.ok, true, started.body.error);

            const session = ctx.hub.registry.get('e2e-live');
            await until(() => session.connected && session.identity.state === 'live',
                { timeout: 60000, label: 'the worker to connect' });
            await until(() => session.latest.status !== null,
                { timeout: 30000, label: 'a status snapshot' });
            assert.equal(session.latest.status.data.active, false);

            panel.send({ v: 1, type: 'subscribe', session: 'e2e-live' });
            await panel.waitFor((message) => message.type === 'subscribed', { timeout: 10000 });
            panel.send({
                v: 1,
                type: 'input',
                session: 'e2e-live',
                content: [{ type: 'text', raw: 'Run the fixture command', modality: 'text' }],
            });
            const accepted = await panel.waitFor((message) => message.type === 'accepted',
                { timeout: 10000, label: 'input acceptance' });
            assert.equal(accepted.action, 'input');

            // `run_command` requires confirmation, so the worker opens a second
            // connection and the hub turns it into a panel prompt.
            const promptMessage = await panel.waitFor(
                (message) => message.type === 'confirmation' && message.open === true,
                { timeout: 60000, label: 'a confirmation prompt' });
            const prompt = promptMessage.confirmation;
            assert.equal(prompt.call.name, 'run_command');
            assert.equal(prompt.verified, true);
            assert.match(prompt.call.arguments.command, /mock stdout/);

            panel.send({
                v: 1, type: 'confirmation', session: 'e2e-live',
                confirmation_id: prompt.confirmation_id,
                decision: 'approved', reason: 'end-to-end test',
            });
            const settled = await panel.waitFor(
                (message) => message.type === 'confirmation' && message.open === false,
                { timeout: 60000, label: 'the prompt to settle' });
            assert.equal(settled.outcome.phase, 'decided');

            const finished = await panel.waitFor(
                (message) => message.type === 'event' && message.envelope.event === 'run_finished',
                { timeout: 90000, label: 'run_finished' });
            assert.equal(finished.envelope.data.status, 'completed',
                JSON.stringify(finished.envelope.data));
            assert.equal(finished.envelope.data.durable, true);

            panel.send({ v: 1, type: 'history', session: 'e2e-live',
                request_id: 'e2e-history', start: 0, limit: 10 });
            const history = await panel.waitFor(
                (message) => message.type === 'event'
                    && message.envelope.event === 'history'
                    && message.envelope.data.request_id === 'e2e-history',
                { timeout: 30000, label: 'worker-backed history' });
            assert.equal(history.envelope.data.total, 1);
            assert.equal(history.envelope.data.turns[0].user[0].raw,
                'Run the fixture command');
            assert.ok(history.envelope.data.turns[0].steps.length >= 1);
            assert.ok(history.envelope.data.turns[0].steps.some(
                (step) => step.tool_calls > 0));
            assert.equal(JSON.stringify(history.envelope.data).includes('mock stderr'), false);

            // The tool really ran: `run_command` inherits the worker's working
            // directory, which the hub set to the session directory.
            const marker = join(sessionDir(ctx.config, 'e2e-live'), 'mock-tool-marker.txt');
            assert.ok(existsSync(marker), `missing tool marker at ${marker}`);

            const transcript = ctx.hub.transcripts.get('e2e-live').toArray();
            // Validate genuine worker projections after the Hub adapter, including
            // status, history, tools, persistence and the final run boundary.
            const check = contractValidator();
            for (const event of [...transcript, history.envelope, session.latest.status]) {
                validateWorkerEvent(event, check);
            }
            check('ConfirmationRequestEnvelope', {
                type: 'confirmation_request', data: prompt,
            });
            const results = transcript.filter((envelope) => envelope.event === 'tool_results');
            assert.ok(results.length >= 1, 'no tool_results event');
            const [result] = results[0].data;
            assert.equal(result.type, 'invoke_return');
            assert.equal(result.role, 'tool');
            assert.match(result.invoke_return.output.raw, /mock stdout/);
            assert.match(result.invoke_return.output.raw, /mock stderr/);
            // A proposed call is not yet classified: the settled query carries
            // the host-resolved security and scheduling class.
            const proposed = transcript.find((envelope) => envelope.event === 'tool_calls').data[0];
            assert.equal(proposed.security, 'default_deny');
            assert.equal(result.invoke_return.query.security, 'require_confirm');
            assert.equal(result.invoke_return.query.type, 'serial_write');
            assert.equal(result.invoke_return.query.id, proposed.id);
            assert.ok(transcript.some((envelope) => envelope.event === 'model_response'));
            assert.ok(transcript.some(
                (envelope) => envelope.event === 'persisted' && envelope.data.boundary === 'before_tools'));

            // The worker owns the authoritative snapshot.
            const snapshotPath = join(persistenceRoot(ctx.config), 'e2e-live', 'state', 'state.json');
            await until(() => existsSync(snapshotPath), { timeout: 30000, label: 'state.json' });
            const snapshot = JSON.parse(readFileSync(snapshotPath, 'utf8'));
            assert.equal(snapshot.loop.status, 'completed');
            assert.equal(snapshot.loop.phase, 'ready');

            const stopped = await api(ctx.base, '/api/sessions/e2e-live/stop', { method: 'POST' });
            assert.equal(stopped.body.ok, true, JSON.stringify(stopped.body));
            assert.equal(session.process.exitCode, 0);
        } finally {
            await panel.close();
            await ctx.hub.stop();
        }
    });

    for (const backend of ['sqlite', 'json']) it('adopts a worker that outlives a crashed hub with ' + backend,
        { timeout: 180000 }, async () => {
        const port = await freePort();
        const scratch = mkdtempSync(join(tmpdir(), 'simplex-hub-orphan-'));
        const dataDir = join(scratch, 'hub');
        // The surviving worker retains all three endpoints across Hub replacement.
        const settings = { port, dataDir, backend, mockPort: await freePort(), toolsPort: await freePort() };
        const first = await startHubProcess(settings);
        let second = null;
        let panel, original;
        try {
            await api(first.base, '/api/sessions', {
                method: 'POST',
                body: { session: 'orphan', spec: { provider: 'mock', model: 'mock-text', modalityAssistProvider: null } },
            });
            const started = await api(first.base, '/api/sessions/orphan/start', { method: 'POST' });
            assert.equal(started.body.ok, true, started.body.error);
            const workerPid = started.body.pid;

            const workerId = await until(async () => {
                const described = await api(first.base, '/api/sessions/orphan');
                const { connected, identity } = described.body.session;
                return connected && identity.state === 'live' && identity.worker_id;
            }, { timeout: 60000, label: 'the first hub to see the worker' });
            // Adoption is only possible when the process record reached disk.
            const storedProcess = () => {
                const path = join(dataDir, 'hub.json');
                return existsSync(path) && JSON.parse(readFileSync(path, 'utf8')).sessions[0]?.process;
            };
            original = await until(() => {
                const p = storedProcess();
                return p?.pid === workerPid && p.pid_start_time && p;
            }, { timeout: 10000, label: 'persisted worker identity' });

            // Simulate a hub crash: the process dies without stopping anything.
            first.child.kill('SIGKILL');
            assert.ok(await waitForExit(first.child));

            // The replacement Hub may take time to start. Exercise several
            // reconnect attempts with the original log pipe readers gone.
            await new Promise(resolve => setTimeout(resolve, 2500));
            assert.ok(isSameProcess(workerPid, original.pid_start_time));
            second = await startHubProcess(settings);
            const adopted = await until(async () => {
                const described = await api(second.base, '/api/sessions/orphan');
                const session = described.body.session;
                return session.process?.state === 'running' && session.connected && session.identity.state === 'live' && session;
            }, { timeout: 30000, label: 'the second hub to adopt the worker' });
            assert.equal(adopted.process.pid, workerPid);
            assert.equal(adopted.identity.worker_id, workerId);
            panel = await connectWorker(second.base.replace('http:', 'ws:') + '/panel/ws');
            panel.send({ v: 1, type: 'subscribe', session: 'orphan' });
            await panel.waitFor(m => m.type === 'subscribed');
            panel.send({ v: 1, type: 'input', session: 'orphan', request_id: 'after-crash',
                content: [{ type: 'text', modality: 'text', raw: 'after-crash' }] });
            const { envelope } = await panel.waitFor(m => m.type === 'event' && m.envelope.event === 'run_finished'
                && m.envelope.request_id === 'after-crash', { timeout: 20000 });
            assert.equal(envelope.worker_id, workerId);
            assert.equal(envelope.data.status, 'completed');
            if (backend === 'sqlite') {
                const snapshot = await api(second.base, '/api/sessions/orphan/snapshot');
                assert.equal(snapshot.body.backend, 'sqlite');
                assert.equal(snapshot.body.state.meta.session_id, 'orphan');
            }

            const stopped = await api(second.base, '/api/sessions/orphan/stop', { method: 'POST' });
            assert.equal(stopped.body.ok, true, JSON.stringify(stopped.body));
            assert.equal(stopped.body.how, 'shutdown-signal');
        } catch (error) {
            const workerLog = join(sessionDir(first.config, 'orphan'), 'logs', 'worker.log');
            const logs = existsSync(workerLog) ? readFileSync(workerLog, 'utf8').slice(-8192) : '(no worker log)';
            throw new Error(
                `${error.message}\nfirst hub:\n${first.output()}\n`
                + `second hub:\n${second?.output() ?? '(not started)'}\nworker log:\n${logs}`,
                { cause: error });
        } finally {
            await panel?.close();
            second?.child.kill('SIGTERM');
            if (second) await waitForExit(second.child);
            if (first.child.exitCode === null && first.child.signalCode === null) {
                first.child.kill('SIGKILL');
                await waitForExit(first.child);
            }
            if (original && isSameProcess(original.pid, original.pid_start_time)) {
                process.kill(original.pid, 'SIGKILL');
                await until(() => !isSameProcess(original.pid, original.pid_start_time));
            }
            rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        }
    });
});
