/** Exercise live steering over the panel and worker sockets, with an offline model. */
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { it } from 'node:test';
import { api, startE2eHub, e2eSkip } from '../helpers/e2e.js';
import { connectWorker, until } from '../helpers/worker.js';
import { createPanelStore } from '../../web/src/state/store.ts';
import { parseHistoryPage } from '../../web/src/state/history.ts';

const content = raw => [{ type: 'text', modality: 'text', raw }];

async function setup(t, model = 'mock-auto', options = {}) {
    const ctx = await startE2eHub({ mock: { slowMs: 900 } });
    const panel = await connectWorker(ctx.wsBase + '/panel/ws');
    t.after(async () => {
        await panel.close();
        await ctx.hub.stop();
        rmSync(ctx.config.dataDir, { recursive: true, force: true, maxRetries: 4 });
    });
    const session = 'steering';
    const created = await api(ctx.base, '/api/sessions', { method: 'POST',
        body: { session, spec: { provider: 'mock', model, ...options } } });
    assert.equal(created.status, 201, created.body.message);
    const started = await api(ctx.base, '/api/sessions/steering/start', { method: 'POST' });
    assert.equal(started.body.ok, true, started.body.error);
    await until(() => ctx.hub.registry.get(session)?.workerCapabilities?.names.includes('steer'),
        { timeout: 15000, label: 'steering capability' });
    const send = data => panel.send({ session, ...data });
    const event = (name, match = () => true) => panel.waitFor(m => m.envelope?.event === name && match(m.envelope),
        { timeout: 15000, label: name }).then(m => m.envelope);
    send({ type: 'subscribe' });
    await panel.waitFor(m => m.type === 'subscribed');
    send({ type: 'input', request_id: 'parent', content: content('start') });
    const { run_id } = await event('run_started');
    const steer = (request_id, raw, target = run_id) =>
        send({ type: 'signal', operation: 'steer', run_id: target, request_id, content: content(raw) });
    const receipt = (id, status) => event('steer', e => e.data.status === status && e.data.request_ids.includes(id));
    return { ctx, panel, send, event, steer, receipt, run_id };
}

it('groups steering behind a complete tool batch in the same run, with per-message receipts',
    { skip: e2eSkip, timeout: 45000 }, async t => {
        const { ctx, panel, send, event, steer, receipt, run_id } = await setup(t);
        const { confirmation } = await panel.waitFor(m => m.type === 'confirmation' && m.open);
        steer('stale', 'wrong run', 'previous');
        await panel.waitFor(m => m.error === 'signal_not_sent' && m.request?.request_id === 'stale');
        steer('a', 'first change');
        steer('b', 'second change');
        await receipt('a', 'pending');
        await receipt('b', 'pending');
        steer('a', 'duplicate change');
        await receipt('a', 'rejected');
        const other = await connectWorker(ctx.wsBase + '/panel/ws');
        try {
            other.send({ type: 'subscribe', session: 'steering' });
            await other.waitFor(m => m.type === 'subscribed');
            other.send({ type: 'signal', operation: 'steer', session: 'steering', run_id,
                request_id: 'c', content: content('third change') });
            await receipt('c', 'pending');
        } finally {
            await other.close();
        }
        send({ type: 'confirmation', confirmation_id: confirmation.confirmation_id, decision: 'denied' });
        const results = await event('tool_results');
        const commit = await receipt('a', 'committed');
        assert.deepEqual(commit.data.request_ids, ['a', 'b', 'c']);
        assert.equal(commit.run_id, run_id);
        assert.equal(commit.request_id, 'parent');
        assert.ok(commit.sequence > results.sequence);
        const finished = await event('run_finished');
        assert.equal(finished.data.status, 'completed', finished.data.error);
        assert.equal(finished.run_id, run_id);
        assert.equal(finished.data.task_exchanges, 2);
        assert.equal(panel.messages.filter(m => m.envelope?.event === 'run_started').length, 1);
        send({ type: 'history', request_id: 'history' });
        const { data } = await event('history');
        assert.equal(data.turns.length, 2);
        assert.equal(data.turns[1].source.request_id, 'a');
        assert.equal(data.turns[1].source.run_id, run_id);
        assert.equal(data.turns[1].steps[0].execution.request_id, 'parent');
        const expected = 'first change\n\nsecond change\n\nthird change';
        assert.equal(data.turns[1].omitted_user_parts, 0);
        assert.equal(data.turns[1].user.map(p => p.raw).join(''), expected);
        const messages = ctx.hub.mock.requests.at(-1).messages;
        assert.deepEqual(messages.slice(-2).map(m => m.role), ['tool', 'user']);
        const body = messages.at(-1).content;
        assert.equal(typeof body === 'string' ? body : body.map(p => p.text).join(''), expected);
    });

it('recovers a full steering batch across bounded history pages with the real panel store',
    { skip: e2eSkip, timeout: 45000 }, async t => {
        const { panel, send, event, steer, receipt } = await setup(t);
        const { confirmation } = await panel.waitFor(m => m.type === 'confirmation' && m.open);
        const texts = Array.from({ length: 64 }, (_, i) => 'input ' + i + ' ' + '世界'.repeat(380));
        for (const [i, text] of texts.entries()) {
            steer('id-' + i, text);
            await receipt('id-' + i, 'pending');
        }
        send({ type: 'confirmation', confirmation_id: confirmation.confirmation_id, decision: 'denied' });
        await receipt('id-63', 'committed');
        await event('run_finished');
        const store = createPanelStore();
        let query = { start: 0, step: 0, user_cursor: { part: 0, offset: 0 } };
        for (let index = 0; index < 5; ++index) {
            const request_id = 'recover-' + index;
            send({ type: 'history', request_id, ...query });
            const envelope = await event('history', e => e.data.request_id === request_id);
            assert.ok(Buffer.byteLength(JSON.stringify(envelope.data)) <= 252 * 1024);
            const page = parseHistoryPage(envelope.data);
            assert.ok(page);
            assert.equal(store.getState().applyHistoryPage('steering', envelope, page), true);
            if (page.next === page.total) break;
            assert.ok(page.next_user_cursor);
            query = { start: page.next, step: page.next_step, user_cursor: page.next_user_cursor };
        }
        const batch = store.getState().view('steering').history[1];
        assert.equal(batch.user.length, 127);
        assert.equal(batch.omitted_user_parts, 0);
        assert.equal(batch.user.map(p => p.raw).join(''), texts.join('\n\n'));
        assert.equal(batch.steps.length, 1);
    });

it('cancels pending steering without starting another run', { skip: e2eSkip, timeout: 45000 }, async t => {
    const { panel, send, event, steer, receipt, run_id } = await setup(t);
    await panel.waitFor(m => m.type === 'confirmation' && m.open);
    steer('a', 'do not commit');
    await receipt('a', 'pending');
    send({ type: 'signal', operation: 'cancel', run_id });
    steer('late', 'do not start');
    await panel.waitFor(m => m.error === 'signal_not_sent' && m.request?.request_id === 'late');
    await receipt('a', 'cancelled');
    assert.equal((await event('run_finished')).data.status, 'cancelled');
    send({ type: 'history', request_id: 'history' });
    assert.equal((await event('history')).data.turns.length, 1);
    assert.equal(panel.messages.filter(m => m.envelope?.event === 'run_started').length, 1);
});

it('continues after a tool-free reply when steering arrived during generation',
    { skip: e2eSkip, timeout: 45000 }, async t => {
        const { ctx, steer, receipt, event, run_id } = await setup(t, 'mock-slow');
        await until(() => ctx.hub.mock.requests.length === 1);
        steer('a', 'one more thing');
        await receipt('a', 'pending');
        await receipt('a', 'committed');
        const finished = await event('run_finished');
        assert.equal(finished.run_id, run_id);
        assert.equal(finished.data.task_exchanges, 2);
        assert.equal(ctx.hub.mock.requests.length, 2);
    });

it('keeps the pending batch out of automatic compaction and preserves the run budget',
    { skip: e2eSkip, timeout: 45000 }, async t => {
        const { ctx, panel, send, event, steer, receipt, run_id } = await setup(t, 'mock-auto',
            { maxExchanges: 1, maxAutoCompactions: 2, autoCompactThreshold: 100000 });
        const { confirmation } = await panel.waitFor(m => m.type === 'confirmation' && m.open);
        ctx.hub.mock.scenarioDelta = () => ({ text: 'Stored summary or final answer.' });
        steer('a', 'only for the task after compact');
        await receipt('a', 'pending');
        send({ type: 'confirmation', confirmation_id: confirmation.confirmation_id, decision: 'denied' });
        const compact = await event('compact_finished');
        const commit = await receipt('a', 'committed');
        assert.ok(commit.sequence > compact.sequence);
        const finished = await event('run_finished');
        assert.equal(finished.run_id, run_id);
        assert.equal(finished.data.status, 'completed', finished.data.error);
        assert.equal(finished.data.task_exchanges, 2);
        assert.equal(finished.data.auto_compact.succeeded, 1);
        const requests = ctx.hub.mock.requests;
        assert.equal(requests.length, 3);
        assert.doesNotMatch(JSON.stringify(requests[1]), /only for the task after compact/);
        assert.match(JSON.stringify(requests[2].messages.at(-1)), /only for the task after compact/);
    });

it('keeps committed steering when the following model request is cancelled',
    { skip: e2eSkip, timeout: 45000 }, async t => {
        const { ctx, send, event, steer, receipt, run_id } = await setup(t, 'mock-slow');
        await until(() => ctx.hub.mock.requests.length === 1);
        steer('keep', 'This turn must survive cancellation');
        await receipt('keep', 'committed');
        await until(() => ctx.hub.mock.requests.length === 2);
        send({ type: 'signal', operation: 'cancel', run_id });
        const finished = await event('run_finished');
        assert.equal(finished.data.status, 'cancelled');
        assert.equal(finished.data.durable, true);
        send({ type: 'history', request_id: 'after-cancel' });
        const { data } = await event('history');
        assert.equal(data.turns.length, 2);
        assert.equal(data.turns[1].user[0].raw, 'This turn must survive cancellation');
    });
