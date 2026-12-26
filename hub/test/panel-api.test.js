/**
 * @file the panel API: REST management, the versioned panel WebSocket, replay,
 * request tracking, worker actions, and the trust boundary around all of it.
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { persistenceRoot } from '../src/launch/config-render.ts';
import { IDENTITY } from '../src/state/registry.ts';
import { connectWorker, upgradeStatus, until, workerEvent } from './helpers/worker.js';
import { startTestHub } from './helpers/hub.js';
import { checkDesktop } from './helpers/desktop.js';
import { boundedHistoryPages, HISTORY_EVENT_MAX_BYTES,
    HISTORY_PANEL_MAX_BYTES } from './helpers/history.ts';

const FIXTURE = join(import.meta.dirname, 'fixtures', 'fake-worker.js');

describe('panel API', () => {
    let ctx;
    const sockets = [];

    before(async () => {
        ctx = await startTestHub({
            worker: { bin: FIXTURE, stopTimeoutMs: 200, sigtermGraceMs: 200, sigkillGraceMs: 1000 },
            ...(process.platform === 'win32' ? { launcher: { kind: 'command',
                command: [process.execPath, FIXTURE, '--config', '{config}', '--session', '{session}'] } } : {}),
        });
    });

    after(async () => {
        for (const socket of sockets) await socket.close();
        await ctx.hub.stop();
    });

    /** Open a panel socket. */
    async function panel() {
        const socket = await connectWorker(`${ctx.wsBase}/panel/ws`);
        sockets.push(socket);
        await socket.waitFor((message) => message.type === 'welcome', { label: 'welcome' });
        return socket;
    }

    /** Fetch a JSON API path. */
    async function api(path, options = {}) {
        const response = await fetch(`${ctx.base}${path}`, {
            ...options,
            headers: { 'Content-Type': 'application/json', ...(options.headers ?? {}) },
            body: options.body === undefined ? undefined : JSON.stringify(options.body),
        });
        const text = await response.text();
        return { status: response.status, body: text ? JSON.parse(text) : null };
    }

    /** Connect a worker event socket that identifies itself. */
    async function identify(session, workerId = 'panel-worker', capabilities = []) {
        const worker = await connectWorker(
            `${ctx.wsBase}/agent/${session.id}/events?token=${session.token}`);
        sockets.push(worker);
        worker.send(workerEvent({
            session: session.id, worker: workerId, sequence: 1, event: 'status',
            data: { active: false, capabilities },
        }));
        await until(() => session.identity.state === IDENTITY.live, { label: 'live identity' });
        return worker;
    }

    it('only forwards steering for the connected, capable worker and the targeted live run', async () => {
        const session = ctx.hub.registry.create('steer-session');
        const worker = await identify(session);
        const socket = await panel();
        const request = { type: 'signal', operation: 'steer', session: session.id, request_id: 'first',
            run_id: 'run', content: [{ type: 'text', modality: 'text', raw: 'follow up' }] };
        socket.send(request);
        const unsupported = await socket.waitFor(m => m.error === 'signal_not_sent');
        assert.match(unsupported.message, /support steer/);
        worker.send(workerEvent({ session: session.id, worker: 'panel-worker', event: 'status', sequence: 2,
            runId: 'run', data: { active: true, capabilities: ['steer'] } }));
        await until(() => session.activeRunId === 'run');
        socket.send({ ...request, request_id: 'stale', run_id: 'old-run' });
        await socket.waitFor(m => m.error === 'signal_not_sent' && m.request?.request_id === 'stale');
        socket.send({ ...request, request_id: 'empty', content: [] });
        await socket.waitFor(m => m.error === 'signal_not_sent' && m.request?.request_id === 'empty');
        socket.send({ ...request, request_id: 'current' });
        const signal = await worker.waitFor(m => m.type === 'signal' && m.data.operation === 'steer');
        assert.deepEqual(signal.data, { operation: 'steer', run_id: 'run',
            request_id: 'current', content: request.content });
        assert.equal(session.requests.size, 0);
        socket.send({ type: 'signal', session: session.id, operation: 'cancel', run_id: 'run' });
        socket.send({ ...request, request_id: 'late' });
        await socket.waitFor(m => m.error === 'signal_not_sent' && m.request?.request_id === 'late');
        assert.equal(worker.messages.filter(m => m.data?.operation === 'steer').length, 1);
    });

    it('welcomes a panel client with metadata and the session list', async () => {
        const session = ctx.hub.registry.create('welcome-session');
        const socket = await panel();
        const welcome = socket.messages.find((message) => message.type === 'welcome');
        assert.equal(welcome.v, 1);
        assert.equal(welcome.hub.name, 'simplex-hub');
        assert.equal(welcome.hub.protocol.version, 1);
        assert.ok(welcome.hub.capabilities.includes('transcript-replay'));
        assert.ok(welcome.sessions.some((entry) => entry.session_id === session.id));
    });

    it('forwards supported history queries without consuming transcript capacity', async () => {
        const session = ctx.hub.registry.create('history-session');
        const worker = await identify(session, 'history-worker', ['session-history']);
        const socket = await panel();
        socket.send({ v: 1, type: 'subscribe', session: session.id });
        await socket.waitFor((message) => message.type === 'subscribed'
            && message.session.session_id === session.id);
        socket.send({ v: 1, type: 'history', session: session.id,
            request_id: 'history-1', start: 0, limit: 10 });
        const query = await worker.waitFor((message) => message.type === 'payload'
            && message.data.operation === 'history');
        assert.equal(query.data.request_id, 'history-1');
        worker.send(workerEvent({ session: session.id, worker: 'history-worker',
            sequence: 2, event: 'history', data: { request_id: 'history-1',
                revision: 1, start: 0, step: 0, next: 1, next_step: 0,
                total: 1, turns: [{ index: 0, user: [],
                    steps: [], omitted_steps: 0 }] } }));
        const reply = await socket.waitFor((message) => message.type === 'event'
            && message.envelope.event === 'history');
        assert.equal(reply.envelope.data.turns.length, 1);
        for (let index = 0; index < 20; index += 1) {
            worker.send(workerEvent({ session: session.id, worker: 'history-worker',
                sequence: index + 3, event: 'history', data: {
                    request_id: `page-${index}`, revision: 1,
                    start: 0, step: 0, next: 0, next_step: 0, total: 0, turns: [],
                } }));
        }
        await socket.waitFor((message) => message.type === 'event'
            && message.envelope.data?.request_id === 'page-19');
        const transcript = ctx.hub.transcripts.get(session.id);
        assert.equal(transcript.toArray().some((entry) => entry.event === 'history'), false);
        assert.equal(transcript.size, 1);
        assert.equal(transcript.sequence, 1);
        assert.equal(transcript.written, 1);
        const laterPanel = await panel();
        laterPanel.send({ v: 1, type: 'subscribe', session: session.id, since: 0 });
        const replay = await laterPanel.waitFor((message) => message.type === 'subscribed'
            && message.session.session_id === session.id);
        assert.equal(replay.transcript.some((entry) => entry.event === 'history'), false);
    });

    it('forwards complete bounded history frames and preserves continuation cursors', async () => {
        const session = ctx.hub.registry.create('bounded-history');
        const worker = await identify(session, 'bounded-worker', ['session-history']);
        const socket = await panel();
        socket.send({ v: 1, type: 'subscribe', session: session.id });
        await socket.waitFor((message) => message.type === 'subscribed'
            && message.session.session_id === session.id);
        for (const [index, data] of boundedHistoryPages().entries()) {
            socket.send({ v: 1, type: 'history', session: session.id,
                request_id: data.request_id, start: data.start, step: data.step, limit: 10 });
            const query = await worker.waitFor((message) => message.type === 'payload'
                && message.data.request_id === data.request_id);
            assert.equal(query.data.start, data.start);
            assert.equal(query.data.step ?? 0, data.step);
            const event = workerEvent({ session: session.id, worker: 'bounded-worker',
                sequence: index + 2, event: 'history', data });
            assert.ok(Buffer.byteLength(JSON.stringify(event), 'utf8') <= HISTORY_EVENT_MAX_BYTES);
            worker.send(event);
            const reply = await socket.waitFor((message) => message.type === 'event'
                && message.envelope.event === 'history'
                && message.envelope.data.request_id === data.request_id);
            assert.ok(Buffer.byteLength(JSON.stringify(reply), 'utf8') <= HISTORY_PANEL_MAX_BYTES);
            assert.deepEqual(reply.envelope.data, data);
            assert.equal(reply.envelope.raw.data, undefined, 'data must not be duplicated in raw');
            assert.equal(socket.closed, null);
        }
        assert.equal(ctx.hub.transcripts.get(session.id).toArray()
            .some((entry) => entry.event === 'history'), false);
    });

    it('gates compact on current worker capabilities and tracks its durable result', async () => {
        const session = ctx.hub.registry.create('compact-session');
        const worker = await identify(session, 'compact-worker');
        const socket = await panel();
        socket.send({ v: 1, type: 'subscribe', session: session.id });
        await socket.waitFor((message) => message.type === 'subscribed');
        socket.send({ v: 1, type: 'input', session: session.id,
            operation: 'compact', request_id: 'unsupported' });
        const denied = await socket.waitFor((message) => message.type === 'error');
        assert.match(denied.message, /context-compact/);
        assert.equal(session.requests.size, 0);
        worker.send(workerEvent({ session: session.id, worker: 'compact-worker',
            sequence: 2, event: 'status', data: { active: false, capabilities: ['context-compact'] } }));
        await until(() => session.workerCapabilities.names.includes('context-compact'));
        socket.send({ v: 1, type: 'input', session: session.id,
            operation: 'compact', request_id: 'compact-1', options: { confirmation: { mode: 'ask' } } });
        const payload = await worker.waitFor((message) => message.type === 'payload');
        assert.equal(payload.data.operation, 'compact');
        assert.equal(Object.hasOwn(payload.data, 'content'), false);
        assert.equal(payload.data.options.confirmation.mode, 'ask');
        worker.send(workerEvent({ session: session.id, worker: 'compact-worker', sequence: 3,
            event: 'input_admitted', requestId: 'compact-1', runId: 'compact-run', data: { operation: 'compact' } }));
        worker.send(workerEvent({ session: session.id, worker: 'compact-worker', sequence: 4,
            event: 'compact_finished', requestId: 'compact-1', runId: 'compact-run',
            data: { summary: 'Saved summary', memory_file: '/worker/memory/state.md',
                removed_turns: 2, revision: 3, durable: true } }));
        const result = await socket.waitFor((message) => message.type === 'event'
            && message.envelope.event === 'compact_finished');
        assert.equal(result.envelope.data.summary, 'Saved summary');
        assert.equal(session.requests.get('compact-1').state, 'admitted');
        assert.ok(ctx.hub.transcripts.get(session.id).toArray().some(
            (event) => event.event === 'compact_finished'));
    });

    it('refuses history until the current worker advertises support', async () => {
        const session = ctx.hub.registry.create('history-gate-session');
        const worker = await connectWorker(
            `${ctx.wsBase}/agent/${session.id}/events?token=${session.token}`);
        sockets.push(worker);
        const socket = await panel();
        socket.send({ v: 1, type: 'history', session: session.id,
            request_id: 'before-status' });
        const unknown = await socket.waitFor((message) => message.type === 'error'
            && message.request?.request_id === 'before-status');
        assert.match(unknown.message, /not advertised/);
        assert.equal(worker.messages.some((message) => message.type === 'payload'), false);

        worker.send(workerEvent({ session: session.id, worker: 'old-worker',
            sequence: 1, event: 'status', data: { active: false, capabilities: [] } }));
        await until(() => session.workerCapabilities?.workerId === 'old-worker',
            { label: 'old worker status' });
        socket.send({ v: 1, type: 'history', session: session.id,
            request_id: 'unsupported' });
        const unsupported = await socket.waitFor((message) => message.type === 'error'
            && message.request?.request_id === 'unsupported');
        assert.match(unsupported.message, /not advertised/);
        assert.equal(worker.messages.some((message) => message.type === 'payload'), false);

        worker.send(workerEvent({ session: session.id, worker: 'old-worker',
            sequence: 2, event: 'status', data: {
                active: false, capabilities: ['session-history'],
            } }));
        await until(() => session.workerCapabilities?.names.includes('session-history'),
            { label: 'history capability' });
        await worker.close();
        const replacement = await identify(session, 'new-worker');
        assert.equal(session.describe().worker_capabilities?.includes('session-history'), false);
        socket.send({ v: 1, type: 'history', session: session.id,
            request_id: 'new-worker-unsupported' });
        const replacementError = await socket.waitFor((message) => message.type === 'error'
            && message.request?.request_id === 'new-worker-unsupported');
        assert.match(replacementError.message, /not advertised/);
        assert.equal(replacement.messages.some((message) => message.type === 'payload'), false);
    });

    it('creates, lists, reads, and deletes sessions over REST', async () => {
        const created = await api('/api/sessions', {
            method: 'POST',
            body: { session: 'rest-created', spec: { provider: 'mock', threads: 2 } },
        });
        assert.equal(created.status, 201);
        assert.equal(created.body.session.session_id, 'rest-created');
        assert.equal(created.body.session.spec.provider, 'mock');

        const duplicate = await api('/api/sessions', { method: 'POST', body: { session: 'rest-created' } });
        assert.equal(duplicate.status, 409);
        assert.equal(duplicate.body.error, 'session_exists');

        const invalid = await api('/api/sessions', { method: 'POST', body: { session: '../etc' } });
        assert.equal(invalid.status, 400);
        assert.equal(invalid.body.error, 'invalid_session');

        const list = await api('/api/sessions');
        assert.equal(list.status, 200);
        assert.ok(list.body.sessions.some((entry) => entry.session_id === 'rest-created'));

        const read = await api('/api/sessions/rest-created');
        assert.equal(read.status, 200);
        assert.equal(read.body.session.session_id, 'rest-created');

        const missing = await api('/api/sessions/nope');
        assert.equal(missing.status, 404);

        const stateDirectory = join(persistenceRoot(ctx.config), 'rest-created', 'state');
        const statePath = join(stateDirectory, 'state.json');
        const eventPath = join(persistenceRoot(ctx.config), 'rest-created', 'events.jsonl');
        mkdirSync(stateDirectory, { recursive: true });
        writeFileSync(statePath, '{"turns":[{"user":"old"}]}');
        writeFileSync(eventPath, '{"event":"old"}\n');
        const sessionRoot = join(persistenceRoot(ctx.config), 'rest-created');
        for (const [subdirectory, file] of [['config', 'config.yaml'],
            ['memory/0001', 'state.md'], ['logs', 'worker.log']]) {
            mkdirSync(join(sessionRoot, subdirectory), { recursive: true });
            writeFileSync(join(sessionRoot, subdirectory, file), 'old session data');
        }


        const removed = await api('/api/sessions/rest-created', { method: 'DELETE' });
        assert.equal(removed.status, 200);
        assert.equal(removed.body.removed, 'rest-created');
        assert.equal(ctx.hub.registry.get('rest-created'), undefined);
        assert.equal(existsSync(statePath), false);
        assert.equal(existsSync(eventPath), false);
        assert.equal(existsSync(sessionRoot), false);

        const recreated = await api('/api/sessions', {
            method: 'POST', body: { session: 'rest-created' },
        });
        assert.equal(recreated.status, 201);
        assert.equal(existsSync(statePath), false);
    });

    it('deletes a session snapshot through the panel socket too', async () => {
        const session = ctx.hub.registry.create('socket-delete');
        const stateDirectory = join(persistenceRoot(ctx.config), session.id, 'state');
        const statePath = join(stateDirectory, 'state.json');
        mkdirSync(stateDirectory, { recursive: true });
        writeFileSync(statePath, '{"turns":[{"user":"old"}]}');
        const socket = await panel();
        socket.send({ v: 1, type: 'delete_session', session: session.id });
        await socket.waitFor((message) => message.type === 'session_removed'
            && message.session === session.id);
        assert.equal(ctx.hub.registry.get(session.id), undefined);
        assert.equal(existsSync(statePath), false);
    });

    it('refuses to delete a session that still has a worker', async () => {
        const session = ctx.hub.registry.create('busy-session');
        await identify(session);
        const refused = await api('/api/sessions/busy-session', { method: 'DELETE' });
        assert.equal(refused.status, 409);
        assert.equal(refused.body.error, 'session_busy');
    });

    it('replays the transcript from a hub sequence number', async () => {
        const session = ctx.hub.registry.create('replay-session');
        const socket = await panel();
        socket.send({ v: 1, type: 'subscribe', session: session.id });
        const subscribed = await socket.waitFor(
            (message) => message.type === 'subscribed' && message.session.session_id === session.id);
        assert.deepEqual(subscribed.transcript, []);
        assert.equal(subscribed.latest, 0);

        const worker = await identify(session, 'replay-worker');
        for (let sequence = 2; sequence <= 4; sequence += 1) {
            worker.send(workerEvent({
                session: session.id,
                worker: 'replay-worker',
                sequence,
                event: 'run_started',
                runId: 'run-9',
            }));
        }
        await until(() => ctx.hub.transcripts.get(session.id).size === 4, { label: 'four events' });
        const first = await socket.waitFor((message) => message.type === 'event');
        assert.equal(first.session, session.id);
        assert.equal(first.hub_seq, 1);
        assert.equal(first.envelope.event, 'status');
        assert.equal(first.envelope.raw.type, 'event');

        const selected = await api(`/api/sessions/${session.id}/events?since=2`);
        assert.equal(selected.status, 200);
        assert.deepEqual(selected.body.events.map((event) => event.hub_sequence), [3, 4]);
        assert.equal(selected.body.latest, 4);

        // A later subscriber resumes from where it stopped.
        const second = await panel();
        second.send({ v: 1, type: 'subscribe', session: session.id, since: 3 });
        const resumed = await second.waitFor(
            (message) => message.type === 'subscribed' && message.session.session_id === session.id);
        assert.deepEqual(resumed.transcript.map((event) => event.hub_sequence), [4]);
    });

    it('sends an input and tracks its outcome from admission', async () => {
        const session = ctx.hub.registry.create('input-session');
        const worker = await identify(session, 'input-worker');
        const socket = await panel();
        socket.send({ v: 1, type: 'subscribe', session: session.id });
        await socket.waitFor((message) => message.type === 'subscribed');

        socket.send({
            v: 1,
            type: 'input',
            session: session.id,
            content: [{ type: 'text', raw: 'hello', modality: 'text' }],
            options: { confirmation: { mode: 'deny' } },
        });
        const accepted = await socket.waitFor((message) => message.type === 'accepted');
        assert.equal(accepted.action, 'input');
        assert.ok(accepted.request_id.length > 0);

        const payload = await worker.waitFor((message) => message.type === 'payload');
        assert.equal(payload.data.operation, 'message');
        assert.deepEqual(payload.data.content, [{ type: 'text', raw: 'hello', modality: 'text' }]);
        assert.deepEqual(payload.data.options, { confirmation: { mode: 'deny' } });
        assert.equal(payload.data.request_id, accepted.request_id);

        const sent = await socket.waitFor(
            (message) => message.type === 'request' && message.request.state === 'sent');
        assert.equal(sent.request.request_id, accepted.request_id);

        worker.send(workerEvent({
            session: session.id,
            worker: 'input-worker',
            sequence: 2,
            event: 'input_admitted',
            requestId: accepted.request_id,
            runId: 'run-input',
        }));
        const admitted = await socket.waitFor(
            (message) => message.type === 'request' && message.request.state === 'admitted');
        assert.equal(admitted.request.request_id, accepted.request_id);
        assert.equal(session.lastRunId, 'run-input');
    });

    it('reports an input rejection with the worker diagnostic', async () => {
        const session = ctx.hub.registry.create('reject-session');
        const worker = await identify(session, 'reject-worker');
        const socket = await panel();
        socket.send({ v: 1, type: 'subscribe', session: session.id });
        await socket.waitFor((message) => message.type === 'subscribed');
        socket.send({ v: 1, type: 'input', session: session.id, content: [{ type: 'text', raw: 'x', modality: 'text' }] });
        const accepted = await socket.waitFor((message) => message.type === 'accepted');
        worker.send(workerEvent({
            session: session.id,
            worker: 'reject-worker',
            sequence: 2,
            event: 'input_rejected',
            data: { request_id: accepted.request_id, message: 'duplicate request_id' },
        }));
        const rejected = await socket.waitFor(
            (message) => message.type === 'request' && message.request.state === 'rejected');
        assert.equal(rejected.request.detail, 'duplicate request_id');
    });

    it('correlates overflow feedback independently of the active request and retains it for replay', async () => {
        const session = ctx.hub.registry.create('overflow-session');
        const worker = await identify(session, 'overflow-worker');
        const socket = await panel();
        socket.send({ v: 1, type: 'subscribe', session: session.id });
        await socket.waitFor((message) => message.type === 'subscribed');
        for (const id of ['active', 'overflow']) {
            socket.send({ v: 1, type: 'input', session: session.id, request_id: id,
                content: [{ type: 'text', raw: id, modality: 'text' }] });
            await socket.waitFor((message) => message.type === 'request'
                && message.request.request_id === id && message.request.state === 'sent');
        }
        worker.send(workerEvent({ session: session.id, worker: 'overflow-worker',
            sequence: 2, event: 'input_admitted', requestId: 'active', runId: 'active-run' }));
        await socket.waitFor((message) => message.type === 'request'
            && message.request.request_id === 'active' && message.request.state === 'admitted');
        const diagnostic = 'Worker input queue is full. Wait for current work to finish, then retry.';
        worker.send(workerEvent({ session: session.id, worker: 'overflow-worker',
            sequence: 3, event: 'input_rejected', requestId: 'overflow', runId: '',
            data: { request_id: 'overflow', operation: 'message', code: 'payload_queue_full', message: diagnostic } }));
        const rejected = await socket.waitFor((message) => message.type === 'request'
            && message.request.request_id === 'overflow' && message.request.state === 'rejected');
        assert.equal(rejected.request.detail, diagnostic);
        assert.equal(session.requests.get('active').state, 'admitted');
        assert.equal(session.lastRunId, 'active-run');
        const reconnected = await panel();
        reconnected.send({ v: 1, type: 'subscribe', session: session.id });
        const replay = await reconnected.waitFor((message) => message.type === 'subscribed');
        const event = replay.transcript.find((envelope) => envelope.event === 'input_rejected');
        assert.equal(event.data.request_id, 'overflow');
        assert.equal(event.data.code, 'payload_queue_full');
        assert.equal(event.run_id, '');
        assert.equal(replay.session.requests.find((entry) => entry.request_id === 'overflow').state, 'rejected');
    });

    it('marks an in-flight input unknown when the worker disappears', async () => {
        const session = ctx.hub.registry.create('unknown-session');
        const worker = await identify(session, 'unknown-worker');
        const socket = await panel();
        socket.send({ v: 1, type: 'subscribe', session: session.id });
        await socket.waitFor((message) => message.type === 'subscribed');
        socket.send({ v: 1, type: 'input', session: session.id, content: [{ type: 'text', raw: 'x', modality: 'text' }] });
        await socket.waitFor((message) => message.type === 'accepted');
        await worker.close();
        await until(() => session.describeRequests().some((entry) => entry.state === 'unknown'),
            { label: 'unknown request outcome' });
    });

    it('refuses input validation mistakes and an offline worker', async () => {
        const session = ctx.hub.registry.create('offline-session');
        const socket = await panel();
        socket.send({ v: 1, type: 'input', session: session.id, content: [{ type: 'text', raw: 'x', modality: 'text' }] });
        const offline = await socket.waitFor((message) => message.type === 'error');
        assert.equal(offline.error, 'input_not_sent');
        assert.match(offline.message, /not connected/);

        await identify(session, 'offline-worker');
        socket.send({ v: 1, type: 'input', session: session.id, content: [] });
        const invalid = await socket.waitFor(
            (message) => message.type === 'error' && message.error === 'input_not_sent'
                && /nonempty array/.test(message.message));
        assert.ok(invalid);
    });

    it('targets cancellation at the most recent run', async () => {
        const session = ctx.hub.registry.create('cancel-session');
        const worker = await identify(session, 'cancel-worker');
        const socket = await panel();
        worker.send(workerEvent({
            session: session.id, worker: 'cancel-worker', sequence: 2,
            event: 'run_started', runId: 'run-cancel',
        }));
        await until(() => session.lastRunId === 'run-cancel');
        socket.send({ v: 1, type: 'signal', session: session.id, operation: 'cancel' });
        const signal = await worker.waitFor(
            (message) => message.type === 'signal' && message.data.operation === 'cancel');
        assert.equal(signal.data.run_id, 'run-cancel');

        socket.send({ v: 1, type: 'signal', session: session.id, operation: 'status' });
        await worker.waitFor(
            (message) => message.type === 'signal' && message.data.operation === 'status');
        await socket.waitFor((message) => message.type === 'accepted' && message.operation === 'status');
    });

    it('answers a confirmation from the panel', async () => {
        const session = ctx.hub.registry.create('confirm-session');
        await identify(session, 'confirm-worker');
        const socket = await panel();
        socket.send({ v: 1, type: 'subscribe', session: session.id });
        await socket.waitFor((message) => message.type === 'subscribed');

        const confirmation = await connectWorker(
            `${ctx.wsBase}/agent/${session.id}/confirm?token=${session.token}`);
        sockets.push(confirmation);
        confirmation.send({
            type: 'confirmation_request',
            data: {
                worker_id: 'confirm-worker',
                session_id: session.id,
                run_id: 'run-1',
                confirmation_id: 'c-panel',
                call: { name: 'run_command', arguments: { command: 'rm -rf /' } },
            },
        });
        const prompt = await socket.waitFor(
            (message) => message.type === 'confirmation' && message.open === true);
        assert.equal(prompt.confirmation.confirmation_id, 'c-panel');
        assert.equal(prompt.confirmation.call.name, 'run_command');

        socket.send({
            v: 1, type: 'confirmation', session: session.id,
            confirmation_id: 'c-panel', decision: 'denied', reason: 'not on my watch',
        });
        const response = await confirmation.waitFor(
            (message) => message.type === 'confirmation_response');
        assert.equal(response.data.decision, 'denied');
        assert.equal(response.data.reason, 'not on my watch');
        assert.equal(response.data.worker_id, 'confirm-worker');
        const closed = await socket.waitFor(
            (message) => message.type === 'confirmation' && message.open === false);
        assert.equal(closed.outcome.phase, 'decided');
        await confirmation.close();
    });

    it('starts, reports, and stops a worker through the API', async () => {
        const created = await api('/api/sessions', {
            method: 'POST',
            body: { session: 'supervised-rest', spec: { threads: 1 } },
        });
        assert.equal(created.status, 201);
        const socket = await panel();
        socket.send({ v: 1, type: 'subscribe', session: 'supervised-rest' });
        await socket.waitFor((message) => message.type === 'subscribed');

        const started = await api('/api/sessions/supervised-rest/start', { method: 'POST' });
        assert.equal(started.status, 200, JSON.stringify(started.body));
        assert.equal(started.body.ok, true);
        const processMessage = await socket.waitFor(
            (message) => message.type === 'process' && message.process?.state === 'running',
            { label: 'running process', timeout: 5000 });
        assert.ok(Number.isInteger(processMessage.process.pid));

        await until(() => ctx.hub.registry.get('supervised-rest').connected,
            { label: 'worker connection', timeout: 5000 });
        // Worker output reaches the hub through a pipe, so wait for the line
        // instead of assuming it arrived with the socket.
        await until(() => ctx.hub.supervisor.logs(ctx.hub.registry.get('supervised-rest'))
            .some((line) => line.includes('fixture: connected')), { label: 'worker output' });
        const logs = await api('/api/sessions/supervised-rest/logs?limit=50');
        assert.equal(logs.status, 200);
        assert.ok(logs.body.lines.some((line) => line.includes('fixture: connected')));
        assert.ok(logs.body.log_path.endsWith('worker.log'));

        const stopped = await api('/api/sessions/supervised-rest/stop', { method: 'POST' });
        assert.equal(stopped.body.ok, true);
        assert.equal(stopped.body.how, 'shutdown-signal');
        const exited = await socket.waitFor(
            (message) => message.type === 'process' && message.process?.state === 'exited');
        assert.equal(exited.process.exit_code, 0);
    });

    it('serves the worker snapshot read-only', async () => {
        const session = ctx.hub.registry.create('snapshot-session');
        const directory = join(persistenceRoot(ctx.config), session.id, 'state');
        mkdirSync(directory, { recursive: true });
        writeFileSync(join(directory, 'state.json'), JSON.stringify({ loop: { status: 'completed' } }));
        writeFileSync(join(directory, 'readable.md'), '# transcript\n');
        const snapshot = await api('/api/sessions/snapshot-session/snapshot');
        assert.equal(snapshot.status, 200);
        assert.deepEqual(snapshot.body.state, { loop: { status: 'completed' } });
        assert.equal(snapshot.body.readable, '# transcript\n');

        const empty = await api('/api/sessions/welcome-session/snapshot');
        assert.equal(empty.status, 200);
        assert.equal(empty.body.state, null);
    });

    it('reports oversized local JSON snapshots and checks worker support separately from tool names', async () => {
        const session = ctx.hub.registry.create('large-snapshot');
        const directory = join(persistenceRoot(ctx.config), session.id, 'state');
        mkdirSync(directory, { recursive: true });
        const file = join(directory, 'state.json');
        const state = { tools: [{ name: 'computer_observe' }, { name: 'computer_act' }] };
        const atLimit = JSON.stringify(state).padEnd(8 * 1024 * 1024);
        writeFileSync(file, atLimit);
        const url = '/api/sessions/large-snapshot/snapshot';
        assert.deepEqual((await api(url)).body.state, state);
        const worker = await identify(session, 'legacy', ['session-history', 'answer-pages']);
        await assert.rejects(checkDesktop(ctx, session, 'direct'), { stderr: /Upgrade the worker/ });
        worker.send(workerEvent({ session: session.id, worker: 'legacy', sequence: 2,
            data: { active: false, capabilities: ['direct-tool-images'] } }));
        await until(() => session.workerCapabilities?.names.includes('direct-tool-images'));
        writeFileSync(file, atLimit + '\n');
        writeFileSync(join(directory, 'readable.md'), '# transcript\n');
        const { status, body } = await api(url);
        assert.equal(status, 200);
        assert.equal(body.state, null);
        assert.match(body.state_error, /state\.json exceeds the 8 MiB local snapshot limit/);
        assert.equal(body.readable, '# transcript\n');
        await assert.rejects(checkDesktop(ctx, session, 'direct'), { stderr: /state\.json exceeds the 8 MiB local snapshot limit/ });
    });

    it('reads custom state paths from YAML and rejects traversal', async () => {
        const session = ctx.hub.registry.create('custom-snapshot');
        const root = join(persistenceRoot(ctx.config), session.id);
        mkdirSync(join(root, 'config'), { recursive: true });
        mkdirSync(join(root, 'checkpoints'), { recursive: true });
        const path = join(root, 'config/config.yaml');
        writeFileSync(path, 'persistence:\n  state: checkpoints\n');
        writeFileSync(join(root, 'checkpoints/state.json'), '{"turns":[]}');
        const snapshot = await api('/api/sessions/custom-snapshot/snapshot');
        assert.deepEqual(snapshot.body.state, { turns: [] });
        assert.equal(snapshot.body.files.state, join(root, 'checkpoints/state.json'));
        writeFileSync(path, 'persistence:\n  state: ../../elsewhere\n');
        const invalid = await api('/api/sessions/custom-snapshot/snapshot');
        assert.equal(invalid.body.state, null);
        assert.match(invalid.body.state_error, /cannot inspect the session state: .*persistence\.state/);
        writeFileSync(path, 'persistence:\n  state: checkpoints\n');
        writeFileSync(join(root, 'checkpoints/state.sqlite3'), '');
        const conflict = await api('/api/sessions/custom-snapshot/snapshot');
        assert.equal(conflict.body.state, null);
        assert.match(conflict.body.state_error, /both JSON and SQLite/);
    });

    it('handles heartbeat, unknown sessions, and unknown message types', async () => {
        const socket = await panel();
        socket.send({ v: 1, type: 'ping' });
        await socket.waitFor((message) => message.type === 'pong');
        socket.send({ v: 1, type: 'input', session: 'never-created', content: [] });
        const unknown = await socket.waitFor(
            (message) => message.type === 'error' && message.error === 'unknown_session');
        assert.match(unknown.message, /never-created/);
        socket.send({ v: 1, type: 'from_the_future', session: 'x' });
        socket.send({ v: 2, type: 'ping' });
        const version = await socket.waitFor(
            (message) => message.type === 'error' && message.error === 'unsupported_version');
        assert.equal(version.v, 1);
        socket.send({ v: 1, type: 'ping' });
        await socket.waitFor((message) => message.type === 'pong');
    });

    it('delivers a confirmation to a client watching a different session', async () => {
        // The defect this pins: prompts were broadcast only to the subscribers
        // of their own session. An operator looking at another session saw a
        // count in the list and nothing else, could not answer, and the worker's
        // deadline denied the call. An approval must not be missable.
        const watched = ctx.hub.registry.create('a1-watched');
        const subject = ctx.hub.registry.create('a1-subject');
        await identify(subject, 'a1-worker');

        const socket = await panel();
        socket.send({ v: 1, type: 'subscribe', session: watched.id });
        await socket.waitFor((message) => message.type === 'subscribed'
            && message.session.session_id === watched.id);

        const confirmation = await connectWorker(
            `${ctx.wsBase}/agent/${subject.id}/confirm?token=${subject.token}`);
        sockets.push(confirmation);
        confirmation.send({
            type: 'confirmation_request',
            data: {
                worker_id: 'a1-worker',
                session_id: subject.id,
                run_id: 'run-a1',
                confirmation_id: 'c-a1',
                call: { name: 'run_command', arguments: { command: 'echo hi' } },
            },
        });

        const prompt = await socket.waitFor(
            (message) => message.type === 'confirmation' && message.open === true,
            { label: 'a confirmation for a session this client never subscribed to' });
        assert.equal(prompt.session, subject.id);
        assert.equal(prompt.confirmation.confirmation_id, 'c-a1');

        // Seeing it is only half of it; answering from here is the behaviour the
        // defect removed.
        socket.send({
            v: 1, type: 'confirmation', session: subject.id,
            confirmation_id: 'c-a1', decision: 'approved', reason: 'reviewed',
        });
        const response = await confirmation.waitFor(
            (message) => message.type === 'confirmation_response');
        assert.equal(response.data.decision, 'approved');
        await confirmation.close();
    });

    it('reports one transcript epoch for the whole hub process', async () => {
        const meta = await api('/api/meta');
        const epoch = meta.body.transcript_epoch;
        assert.equal(typeof epoch, 'string', 'meta carries no transcript_epoch');
        assert.ok(epoch.length > 0);

        // Announced as a capability, so a client can check before relying on it.
        assert.ok(meta.body.capabilities.includes('transcript-epoch'));

        const socket = await panel();
        const welcome = socket.messages.find((message) => message.type === 'welcome');
        assert.equal(welcome.hub.transcript_epoch, epoch, 'welcome disagrees with meta');

        const session = ctx.hub.registry.create('epoch-session');
        socket.send({ v: 1, type: 'subscribe', session: session.id });
        const subscribed = await socket.waitFor((message) => message.type === 'subscribed'
            && message.session.session_id === session.id);
        assert.equal(subscribed.transcript_epoch, epoch,
            'subscribed disagrees with meta, so a client cannot detect a stale cursor');

        // It identifies the process, not the connection.
        const second = await panel();
        assert.equal(second.messages.find((m) => m.type === 'welcome').hub.transcript_epoch, epoch);
    });

    it('gives a second hub process a different epoch', async () => {
        // The reason the epoch exists: `hub_sequence` restarts at 1 with each
        // process, so a cursor from the first hub must not look valid to the
        // second one.
        const first = await api('/api/meta');
        const other = await startTestHub();
        try {
            const response = await fetch(`${other.base}/api/meta`);
            const body = await response.json();
            assert.notEqual(body.transcript_epoch, first.body.transcript_epoch,
                'two hub processes report the same epoch');
        } finally {
            await other.hub.stop();
        }
    });

    it('advertises its capabilities and lists them per response', async () => {
        const first = await api('/api/meta');
        assert.ok(first.body.capabilities.length > 0);

        // Each response gets its own array: handing the same one to every caller
        // lets one of them mutate it for everybody.
        first.body.capabilities.push('invented');
        const second = await api('/api/meta');
        assert.ok(!second.body.capabilities.includes('invented'),
            'a capability list was shared between responses');
    });
});

describe('panel trust boundary', () => {
    it('requires the configured token for REST and the panel socket', async () => {
        const ctx = await startTestHub({ panel: { token: 'sekret' } });
        try {
            // Metadata stays readable without a token: the panel needs it to
            // render a token prompt, and it exposes no paths or credentials.
            const meta = await fetch(`${ctx.base}/api/meta`);
            assert.equal(meta.status, 200);
            assert.equal((await meta.json()).name, 'simplex-hub');

            const denied = await fetch(`${ctx.base}/api/sessions`);
            assert.equal(denied.status, 401);
            const allowed = await fetch(`${ctx.base}/api/sessions?token=sekret`);
            assert.equal(allowed.status, 200);
            const header = await fetch(`${ctx.base}/api/sessions`, {
                headers: { Authorization: 'Bearer sekret' },
            });
            assert.equal(header.status, 200);
            assert.equal(await upgradeStatus(`${ctx.wsBase}/panel/ws`), 401);
            assert.equal(await upgradeStatus(`${ctx.wsBase}/panel/ws?token=sekret`), 101);
            // The worker-facing routes keep using session tokens.
            const session = ctx.hub.registry.create('token-boundary');
            assert.equal(await upgradeStatus(
                `${ctx.wsBase}/agent/token-boundary/events?token=${session.token}`), 101);
            assert.equal(await upgradeStatus(
                `${ctx.wsBase}/agent/token-boundary/events?token=sekret`), 401);
        } finally {
            await ctx.hub.stop();
        }
    });

    it('refuses a panel upgrade from a foreign origin', async () => {
        const ctx = await startTestHub();
        try {
            const socket = new (await import('ws')).WebSocket(`${ctx.wsBase}/panel/ws`, {
                headers: { Origin: 'http://evil.example' },
            });
            const status = await new Promise((resolve) => {
                socket.once('unexpected-response', (_request, response) => {
                    response.resume();
                    resolve(response.statusCode);
                });
                socket.once('error', () => resolve('error'));
                socket.once('open', () => resolve(101));
            });
            assert.equal(status, 403);
            socket.terminate();
        } finally {
            await ctx.hub.stop();
        }
    });
});
