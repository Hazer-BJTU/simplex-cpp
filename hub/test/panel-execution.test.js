/** Exercise the shared execution boundary without React render timing. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createPanelClient } from '../web/src/lib/client.ts';
import { memoryStorage } from '../web/src/lib/token.ts';
import { createPanelStore } from '../web/src/state/store.ts';
import { buildRounds } from '../web/src/app/rounds.ts';
import { reconcileHistory } from '../web/src/app/history-rounds.ts';

async function setup(t, steering = false) {
    const capabilities = steering ? ['context-compact', 'steer'] : ['context-compact'];
    const store = createPanelStore();
    const sessions = ['demo', 'other'].map(session_id => ({
        session_id, created_at: '', spec: {}, connected: true,
        identity: { state: 'live', worker_id: 'worker', since: null },
        worker_capabilities: capabilities,
        stats: { events: 0, gaps: 0, duplicates: 0, protocolErrors: 0, incarnations: 1 },
        last_run_id: '', last_event_at: null, last_event: null,
        confirmations: [], process: null, requests: [],
    }));
    const hub = { name: 'simplex-hub', version: 'test',
        protocol: { name: 'simplex-hub-panel', version: 1 }, worker_protocol: '1',
        capabilities, transcript_epoch: 'epoch' };
    let socket;
    class Socket {
        readyState = 0;
        sent = [];
        fail = false;
        constructor() { socket = this; }
        send(text) {
            if (this.fail) throw new Error('lost transport');
            this.sent.push(JSON.parse(text));
        }
        close() { this.readyState = 3; this.onclose?.(); }
        receive(message) { this.onmessage?.({ data: JSON.stringify({ v: 1, ...message }) }); }
    }
    const client = createPanelClient({ store, WebSocketImpl: Socket,
        location: new URL('http://localhost/?session=demo'), storage: memoryStorage(),
        fetchImpl: async path => new Response(JSON.stringify(path.endsWith('/meta') ? hub : { sessions })),
    });
    t.after(() => client.stop());
    await client.start();
    socket.readyState = 1;
    socket.onopen();
    socket.receive({ type: 'welcome', hub, sessions, subscriptions: [] });
    let sequence = 0;
    const emit = (event, request, data = {}, worker = 'worker', run_id = 'run') => socket.receive({
        type: 'event', session: 'demo', envelope: {
            type: 'event', event, session_id: 'demo', worker_id: worker,
            sequence: ++sequence, hub_sequence: sequence, run_id, request_id: request,
            data,
        },
    });
    const inputs = () => socket.sent.filter(frame => frame.type === 'input');
    return { store, client, socket, sessions, emit, inputs };
}

test('steering keeps one execution and restores the user turn at its receipt on replay', async t => {
    const { store, client, socket, emit, inputs } = await setup(t, true);
    const send = (raw, target = 'run') => client.sendInput('demo', [{ type: 'text', raw, modality: 'text' }],
        'steer', undefined, undefined, undefined, target);
    assert.equal(send('idle'), false);
    emit('input_admitted', 'original', { operation: 'message' });
    emit('run_started', 'original');
    assert.equal(send('wrong', 'old'), false);
    assert.ok(send('one') && send('two'));
    const ids = socket.sent.filter(m => m.operation === 'steer').map(m => m.request_id);
    assert.equal(new Set(ids).size, 2);
    assert.equal(inputs().length, 0);
    assert.equal(store.getState().pendingExecutions.size, 0);
    for (const id of ids) emit('steer', 'original', { status: 'pending', request_ids: [id] });
    const items = () => store.getState().view('demo').items;
    const outbox = () => items().filter(item => item.kind === 'outbox');
    assert.deepEqual(outbox().map(item => item.steer.status), ['pending', 'pending']);
    emit('model_response', 'original', { content: [{ type: 'text', raw: 'first' }], commit_sequence: '1' });
    emit('steer', 'original', { status: 'committed', request_ids: ids });
    emit('model_response', 'original', { content: [{ type: 'text', raw: 'follow-up' }], commit_sequence: '2' });
    emit('run_finished', 'original', { status: 'completed' });
    const rounds = buildRounds(items(), new Map());
    assert.equal(rounds.length, 1);
    const entries = rounds[0].timeline.filter(e => ['steer', 'assistant'].includes(e.kind));
    assert.deepEqual(entries.map(e => e.kind), ['assistant', 'steer', 'assistant']);
    assert.deepEqual(entries[1].items.map(m => m.parts[0].raw), ['one', 'two']);
    const replay = buildRounds(items().filter(item => item.kind !== 'outbox'), new Map());
    const history = ['original', ids[0]].map((request_id, index) => ({
        index, steps: [], user: [{ type: 'text', raw: index ? 'one two' : 'original' }],
        source: { worker_id: 'worker', run_id: 'run', request_id },
    }));
    const restored = reconcileHistory(history, replay, 20, 'worker');
    assert.equal(restored.olderHistory.length, 0);
    assert.equal(restored.restoredRuns[0].timeline.find(e => e.kind === 'steer').historical, history[1]);
    assert.equal(restored.historyForRun.get(replay[0].key), history[0]);
});

test('steering survives a same-worker reconnect, but a replacement leaves delivery unknown', async t => {
    const { store, client, socket, emit, sessions } = await setup(t, true);
    emit('input_admitted', 'parent', { operation: 'message' });
    const follow = () => {
        assert.ok(client.sendInput('demo', [{ type: 'text', modality: 'text', raw: 'steer' }],
            'steer', undefined, undefined, undefined, 'run'));
        const request_ids = [socket.sent.at(-1).request_id];
        emit('steer', 'parent', { status: 'pending', request_ids });
        return request_ids;
    };
    const latest = () => store.getState().view('demo').items.findLast(x => x.kind === 'outbox').steer.status;
    const first = follow();
    const disconnect = () => socket.receive({ type: 'connection', session: 'demo', connected: false,
        identity: { state: 'stale', worker_id: 'worker' } });
    disconnect();
    assert.equal(latest(), 'pending');
    store.getState().upsertSession(sessions[0]);
    store.getState().applySnapshot({ session: sessions[0], transcript: [] });
    emit('steer', 'parent', { status: 'committed', request_ids: first });
    assert.equal(latest(), 'committed');
    emit('run_started', 'parent');
    follow();
    disconnect();
    socket.receive({ type: 'connection', session: 'demo', connected: true,
        identity: { state: 'live', worker_id: 'replacement' } });
    assert.equal(latest(), 'unknown');
    emit('ready', '', { active: false }, 'replacement');
    emit('run_started', 'next', {}, 'replacement');
    emit('run_finished', 'next', { status: 'completed' }, 'replacement');
    assert.equal(latest(), 'unknown');
    assert.equal(socket.sent.filter(frame => frame.operation === 'steer').length, 2);
});

test('a rejected retry cannot overwrite an acknowledged steer or duplicate its bubble', async t => {
    const { store, client, socket, emit } = await setup(t, true);
    emit('input_admitted', 'parent', { operation: 'message' });
    assert.ok(client.sendInput('demo', [{ type: 'text', modality: 'text', raw: 'only once' }],
        'steer', undefined, undefined, undefined, 'run'));
    const request_ids = [socket.sent.at(-1).request_id];
    emit('steer', 'parent', { status: 'pending', request_ids });
    emit('steer', '', { status: 'rejected', request_ids, message: 'Duplicate request ID.' }, 'worker', '');
    const items = () => store.getState().view('demo').items;
    assert.equal(items().find(item => item.kind === 'outbox').steer.status, 'pending');
    emit('steer', 'parent', { status: 'committed', request_ids });
    emit('steer', 'parent', { status: 'committed', request_ids });
    const entries = buildRounds(items(), new Map())[0].timeline.filter(e => e.kind === 'steer');
    assert.equal(entries.length, 1);
    assert.equal(entries[0].items[0].state, 'admitted');
});

test('steering declines stale, compact and cancelling sessions and refunds unsent drafts', async t => {
    const { store, client, socket, emit } = await setup(t, true);
    const send = () => client.sendInput('demo', [{ type: 'text', raw: 'draft', modality: 'text' }],
        'steer', undefined, undefined, undefined, 'run');
    emit('input_admitted', 'manual', { operation: 'compact' });
    assert.equal(send(), false);
    emit('run_finished', 'manual', { status: 'completed' });
    emit('input_admitted', 'task', { operation: 'message' });
    assert.ok(send());
    const request = socket.sent.at(-1);
    socket.receive({ type: 'error', error: 'signal_not_sent', request, message: 'expired' });
    assert.equal(store.getState().failedInput.parts[0].raw, 'draft');
    assert.ok(send());
    const id = socket.sent.at(-1).request_id;
    assert.ok(client.sendSignal('demo', 'cancel'));
    assert.equal(send(), false);
    emit('steer', 'task', { status: 'cancelled', request_ids: [id], message: 'Cancelled' });
    emit('run_finished', 'task', { status: 'cancelled' });
    assert.equal(store.getState().view('demo').items.find(item => item.kind === 'outbox').steer.status, 'cancelled');
});

test('all execution paths snapshot current options and reserve admission synchronously', async t => {
    const { store, client, socket, emit, inputs } = await setup(t);
    store.getState().setConfirmMode('demo', 'approve');
    assert.equal(client.sendInput('demo', [{ type: 'text', raw: 'task' }]), true);
    const first = inputs().at(-1);
    assert.deepEqual(first.options, { confirmation: { mode: 'approve' } });
    assert.equal(client.sendInput('demo', [], 'continue'), false);
    assert.equal(client.sendInput('demo', [], 'compact'), false);
    // Receipt/admitted request tracking can precede the actual admission event.
    socket.receive({ type: 'request', session: 'demo', request: {
        request_id: first.request_id, operation: 'message', state: 'admitted',
        sent_at: '', settled_at: '', detail: '',
    } });
    assert.equal(client.sendInput('demo', [], 'continue'), false);
    emit('input_admitted', first.request_id, { operation: 'message' });
    assert.equal(store.getState().pendingExecutions.size, 0);
    assert.equal(client.sendInput('demo', [], 'continue'), false, 'active run still guards admission');
    emit('run_finished', first.request_id, { status: 'failed', failure: {
        stage: 'model_request', can_continue: true, error: 'fixture',
    } });
    store.getState().setConfirmMode('demo', 'ask');
    emit('options', undefined, { model: {
        available: [{ name: 'model', options: ['first', 'second'] }], current: { model: 'first' },
    } });
    store.getState().setModelOption('demo', 'model', 'second');
    assert.equal(client.sendInput('demo', [], 'continue'), true);
    const retry = inputs().at(-1);
    assert.deepEqual(retry.options, { confirmation: { mode: 'ask' }, model: { model: 'second' } });
    assert.equal(Object.hasOwn(retry, 'content'), false);
    emit('input_rejected', retry.request_id, { request_id: 'unrelated', message: 'other request' });
    assert.equal(client.sendInput('demo', [], 'compact'), false);
    emit('input_rejected', retry.request_id, { request_id: retry.request_id, message: 'rejected' });
    assert.equal(client.sendInput('demo', [], 'compact'), true);
    assert.deepEqual(inputs().at(-1).options, retry.options);
    assert.equal(client.sendInput('other', [{ type: 'text', raw: 'independent' }]), true);
});

test('send failure and Hub rejection release only their own admission reservation', async t => {
    const { store, client, socket, inputs } = await setup(t);
    socket.fail = true;
    assert.equal(client.sendInput('demo', [{ type: 'text', raw: 'draft' }]), false);
    assert.equal(store.getState().pendingExecutions.size, 0);
    assert.equal(store.getState().failedInput.parts[0].raw, 'draft');
    socket.fail = false;
    assert.equal(client.sendInput('demo', [], 'continue'), true);
    const request = inputs().at(-1);
    socket.receive({ type: 'error', session: 'demo', error: 'rejected', message: 'not available',
        request: { ...request, request_id: 'other' } });
    assert.equal(store.getState().pendingExecutions.size, 1);
    socket.receive({ type: 'error', session: 'demo', error: 'rejected', message: 'not available', request });
    assert.equal(store.getState().pendingExecutions.size, 0);
    assert.equal(client.sendInput('demo', [], 'compact'), true);
});

for (const change of ['disconnect', 'replacement', 'panel-close']) {
    test(`${change} abandons channel-local admission without replaying input`, async t => {
        const { store, client, socket, sessions, inputs } = await setup(t);
        assert.equal(client.sendInput('demo', [], 'continue'), true);
        const original = inputs().at(-1);
        if (change === 'panel-close') {
            client.stop();
        } else if (change === 'disconnect') {
            socket.receive({ type: 'connection', session: 'demo', connected: false });
            assert.equal(client.sendInput('demo', [], 'continue'), false);
            socket.receive({ type: 'connection', session: 'demo', connected: true });
        } else {
            socket.receive({ type: 'session', session: { ...sessions[0],
                identity: { state: 'live', worker_id: 'replacement', since: null } } });
        }
        assert.equal(store.getState().pendingExecutions.size, 0);
        assert.equal(inputs().length, 1, 'never resend after losing the outcome');
        if (change !== 'panel-close') {
            assert.equal(client.sendInput('demo', [], 'compact'), true);
            // Late settlement from the abandoned request cannot unlock the new one.
            socket.receive({ type: 'request', session: 'demo', request: {
                request_id: original.request_id, operation: 'continue', state: 'rejected',
                sent_at: '', settled_at: '', detail: '',
            } });
            assert.equal(store.getState().pendingExecutions.size, 1);
        }
    });
}

test('a reentrant store listener cannot send before the first outbox is published', async t => {
    const { store, client, inputs } = await setup(t);
    let attempted = false;
    let nested;
    const unsubscribe = store.subscribe(state => {
        if (!attempted && state.pendingExecutions.has('demo')) {
            attempted = true;
            nested = client.sendInput('demo', [], 'compact');
        }
    });
    t.after(unsubscribe);
    assert.equal(client.sendInput('demo', [], 'continue'), true);
    assert.equal(nested, false);
    assert.equal(inputs().length, 1);
});

test('transcript replacement cannot unlock pending admission or strand it after a correlated event', async t => {
    const { store, client, socket, sessions, emit, inputs } = await setup(t);
    assert.equal(client.sendInput('demo', [], 'continue'), true);
    const request = inputs().at(-1);
    socket.receive({ type: 'snapshot', session: sessions[0], transcript: [] });
    assert.equal(client.sendInput('demo', [], 'compact'), false);
    emit('input_admitted', request.request_id, { operation: 'continue' });
    assert.equal(store.getState().pendingExecutions.size, 0);
    assert.equal(client.sendInput('demo', [], 'compact'), false, 'admitted run is active');
    emit('run_finished', request.request_id, { status: 'completed' });
    assert.equal(client.sendInput('demo', [], 'compact'), true);
});

for (const delivery of ['snapshot', 'replay-reset', 'replay-delta']) {
    for (const active of [false, true]) {
        test(`${delivery} settles an older execution while the later run is ${active ? 'active' : 'finished'}`, async t => {
            const { store, client, socket, sessions, inputs } = await setup(t);
            assert.equal(client.sendInput('demo', [], 'continue'), true);
            const requestId = inputs().at(-1).request_id;
            let sequence = 0;
            const event = (request_id, name) => ({
                type: 'event', event: name, session_id: 'demo', worker_id: 'worker',
                sequence: ++sequence, hub_sequence: sequence, request_id, run_id: request_id,
                data: name === 'input_admitted' ? { operation: 'continue' } : { status: 'completed' },
            });
            const transcript = [
                ...['input_admitted', 'run_started', 'run_finished'].map(name => event(requestId, name)),
                ...['input_admitted', 'run_started', 'run_finished'].map(name => event('another-panel', name)),
                ...(active ? ['input_admitted', 'run_started'].map(name => event('still-running', name)) : []),
            ];
            const session = { ...sessions[0], requests: [{
                request_id: requestId, operation: 'continue', state: 'admitted',
                sent_at: '', settled_at: '', detail: '',
            }] };
            const message = delivery === 'snapshot'
                ? { type: 'snapshot', session, transcript }
                : { type: 'subscribed', session, transcript, latest: sequence, logs: [],
                    ...(delivery === 'replay-reset' ? { replay_reset: true } : {}) };
            socket.receive(message);
            const state = store.getState();
            assert.notEqual(state.views.get('demo').latestEvents.run_finished.request_id, requestId);
            assert.equal(state.views.get('demo').requests.get(requestId).state, 'admitted');
            assert.equal(state.pendingExecutions.size, 0);
            assert.equal(state.views.get('demo').runActive, active);
            assert.equal(client.sendInput('demo', [], 'compact'), !active);
        });
    }
}

test('replay evidence must match both request and worker, not just an admitted record', async t => {
    const { store, client, socket, sessions, inputs } = await setup(t);
    assert.equal(client.sendInput('demo', [], 'continue'), true);
    const requestId = inputs().at(-1).request_id;
    socket.receive({ type: 'snapshot', session: { ...sessions[0], requests: [{
        request_id: requestId, operation: 'continue', state: 'admitted',
        sent_at: '', settled_at: '', detail: '',
    }] }, transcript: [{
        type: 'event', event: 'run_finished', session_id: 'demo', worker_id: 'old-worker',
        sequence: 1, hub_sequence: 1, request_id: requestId, run_id: 'old-run', data: { status: 'completed' },
    }] });
    assert.equal(store.getState().pendingExecutions.size, 1);
    assert.equal(client.sendInput('demo', [], 'continue'), false);
});

for (const name of ['ready', 'status']) {
    for (const delivery of ['live', 'snapshot', 'replay']) {
        test(`${delivery} ${name} makes a restored idle worker available despite running checkpoint`, async t => {
            const { store, client, socket, sessions, emit, inputs } = await setup(t);
            emit('run_started', 'interrupted');
            store.getState().setCancelPending('demo', true);
            const event = {
                type: 'event', event: name, session_id: 'demo', worker_id: 'restarted-worker',
                sequence: 2, hub_sequence: 2, request_id: '', run_id: '',
                data: { active: false, loop: { status: 'running', phase: 'tools' } },
            };
            if (delivery === 'live') {
                socket.receive({ type: 'event', session: 'demo', envelope: event });
            } else {
                socket.receive({ type: delivery === 'snapshot' ? 'snapshot' : 'subscribed',
                    session: { ...sessions[0], identity: { state: 'live', worker_id: 'restarted-worker', since: null } },
                    transcript: [event], latest: 2, logs: [],
                    ...(delivery === 'replay' ? { replay_reset: true } : {}) });
            }
            const view = store.getState().views.get('demo');
            assert.equal(view.runActive, false);
            assert.equal(view.cancelPending, false);
            assert.equal(client.sendInput('demo', [{ type: 'text', raw: 'Continue the task' }]), true);
            assert.equal(inputs().length, 1);
        });
    }
}
