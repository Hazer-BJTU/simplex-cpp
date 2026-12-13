/** Drive the actual intrinsic tools through deterministic Chat Completions calls. */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { it } from 'node:test';
import { startE2eHub, e2eSkip } from '../helpers/e2e.js';
import { until } from '../helpers/worker.js';
import { renderSessionConfig, sessionDir, workerConfigPath } from '../../src/launch/config-render.ts';

for (const mode of ['native', 'declared']) it(`the real worker forks, sends, receives, continues, compacts and stops through ${mode} tools`,
    { skip: e2eSkip, timeout: 60000 }, async t => {
        const ctx = await startE2eHub();
        t.after(() => ctx.hub.stop());
        const spec = { provider: 'mock', model: 'mock-text' };
        const parent = ctx.hub.registry.create('intrinsic-subagent-parent', spec);
        const paths = [];
        ctx.hub.toolHttp.server.on('upgrade', request => paths.push(request.url.split('?')[0]));
        if (mode === 'declared') {
            const { document } = renderSessionConfig({ config: ctx.config, sessionId: parent.id, rawSpec: spec,
                endpoints: ctx.hub.supervisor.endpointsFor(parent.id, parent.token),
                mock: { baseUrl: ctx.hub.mock.baseUrl } });
            const tool = (name, route, keys) => ({
                name, route, description: 'Exercise ' + name,
                argument_schema: { type: 'object', additionalProperties: false,
                    properties: Object.fromEntries(keys.map(key => [key, { type: 'string', description: key }])) },
            });
            document.hub_remote_call.tools = [
                tool('subagent_fork', 'subagent/clean-fork', []),
                tool('subagent_send', 'subagent/send', ['subagent_id', 'operation', 'request']),
                tool('subagent_receive', 'subagent/receive', ['subagent_id']),
            ];
            const path = workerConfigPath(ctx.config, parent.id);
            mkdirSync(dirname(path), { recursive: true });
            writeFileSync(path, JSON.stringify(document));
        }
        const marker = 'delegate-via-real-intrinsic-tools';
        let phase = 'fork';
        let childId;
        let childRequest;
        let failedSends = 0;
        let sequence = 0;
        const calls = [];
        const responses = [];
        const invoke = (name, args) => {
            calls.push({ name, args });
            return { toolCall: { index: 0, id: `subagent-tool-${++sequence}`, type: 'function',
                function: { name, arguments: JSON.stringify(args) } } };
        };
        // A small fixture model delay allows independent worker/event channels to
        // progress. The tool itself remains a one-shot snapshot, never a long poll.
        const handle = ctx.hub.mock.handle.bind(ctx.hub.mock);
        ctx.hub.mock.handle = async (req, res) => {
            await new Promise(resolve => setTimeout(resolve, 75));
            await handle(req, res);
        };
        ctx.hub.mock.scenarioDelta = (_scenario, body) => {
            const lastUser = [...body.messages].reverse().find(message => message.role === 'user');
            if (!JSON.stringify(lastUser?.content).includes(marker)) {
                return { text: 'offline child answer 🌻' };
            }
            const result = [...body.messages].reverse().find(message => message.role === 'tool');
            const text = typeof result?.content === 'string' ? result.content : '';
            if (result) {
                responses.push(text);
                assert.doesNotMatch(text, /invalid subagent result|subagent exchange failed|hub rejected subagent request|subagent receive (?:failed|rejected)/);
            }
            assert.ok(sequence < 100, 'delegation fixture must make bounded progress');
            switch (phase) {
                case 'fork':
                    phase = 'ready';
                    return invoke('subagent_fork', {});
                case 'ready': {
                    childId ??= text.match(/\[\[subagent_id\]\]: (subagent-[\w-]+)/)?.[1];
                    assert.ok(childId, `fork must return a child ID: ${text}`);
                    if (!text.includes('[[lifecycle]]: ready') || !text.includes('[[connected]]: true')) {
                        return invoke('subagent_receive', { subagent_id: childId });
                    }
                    const child = ctx.hub.registry.require(childId);
                    assert.notEqual(child.identity.workerId, parent.identity.workerId);
                    assert.equal(child.subagent.policy, 'ask');
                    assert.equal(ctx.hub.subagents.children.get(childId).conversation.value.turns.length, 0);
                    phase = 'message-sent';
                    return invoke('subagent_send', { subagent_id: childId, operation: 'message',
                        // Compaction requires a measurable context reduction,
                        // so give the child enough disposable history.
                        request: 'Return the offline child answer. ' + 'Supporting context. '.repeat(2000) });
                }
                case 'message-sent':
                case 'continue-sent':
                case 'compact-sent':
                    childRequest = text.match(/\[\[request_id\]\]: ([\w-]+)/)?.[1];
                    assert.ok(childRequest, text);
                    assert.match(text, /\[\[state\]\]: sent/);
                    phase = phase.replace('-sent', '-received');
                    return invoke('subagent_receive', { subagent_id: childId });
                case 'message-received':
                case 'continue-received':
                case 'compact-received': {
                    const outcome = text.includes(`[[request_id]]: ${childRequest}\n`) ? text : '';
                    if (outcome.includes('[[state]]: finished')) {
                        assert.match(outcome, /\[\[status\]\]: completed/, 'child operation failed');
                    }
                    if (!outcome.includes('[[state]]: finished')
                        || !outcome.includes('[[status]]: completed')
                        || !text.includes('offline child answer')
                        || !text.includes(`[[response_request_id]]: ${childRequest}\n`)) {
                        return invoke('subagent_receive', { subagent_id: childId });
                    }
                    const record = ctx.hub.subagents.children.get(childId);
                    if (phase === 'message-received') {
                        assert.equal(record.conversation.value.turns.length, 1);
                        phase = 'continue-sent';
                        return invoke('subagent_send', { subagent_id: childId, operation: 'continue' });
                    }
                    if (phase === 'continue-received') {
                        assert.equal(record.conversation.value.turns.length, 1,
                            'continue must resume without an empty user turn');
                        phase = 'compact-sent';
                        return invoke('subagent_send', { subagent_id: childId, operation: 'compact' });
                    }
                    assert.match(text, /response \(\d+ bytes\):/);
                    assert.ok(text.includes(`[[response_request_id]]: ${childRequest}\n`));
                    if (mode === 'declared') {
                        // Fail after the Hub records dispatch intent. A fresh
                        // RPC could duplicate work if the peer got the first one.
                        const connection = record.session.connection;
                        const send = connection.sendPayload;
                        connection.sendPayload = () => {
                            connection.sendPayload = send;
                            ++failedSends;
                            throw new Error('injected child transport failure');
                        };
                        phase = 'uncertain';
                        return invoke('subagent_send', { subagent_id: childId, operation: 'continue' });
                    }
                    phase = 'stopping';
                    return invoke('subagent_send', { subagent_id: childId, operation: 'stop' });
                }
                case 'uncertain':
                    assert.match(text, /delivery_unknown/);
                    assert.match(text, /delivery is uncertain/i);
                    assert.match(text, /inspect child status before sending again/i);
                    assert.doesNotMatch(text, /Hub rejected|injected child transport failure|inspect receive instead/);
                    phase = 'stopping';
                    return invoke('subagent_send', { subagent_id: childId, operation: 'stop' });
                case 'stopping':
                    assert.match(text, /\[\[operation_id\]\]:/);
                    assert.match(text, /\[\[state\]\]: stopping/);
                    phase = 'complete';
                    return { text: 'delegation complete' };
                default:
                    return { text: 'delegation complete' };
            }
        };
        const started = await ctx.hub.supervisor.start(parent);
        assert.equal(started.ok, true, started.error);
        await until(() => parent.workerCapabilities?.names.includes('session-history'), { timeout: 10000 });
        parent.connection.sendPayload({ type: 'payload', data: {
            operation: 'message', request_id: 'delegate-request',
            ...(mode === 'declared' ? { options: { confirmation: { mode: 'approve' } } } : {}),
            content: [{ type: 'text', modality: 'text', raw: marker }],
        } });
        await until(() => phase === 'complete' && !parent.activeRunId, { timeout: 40000 });
        assert.equal(ctx.hub.mock.failures.length, 0);
        assert.ok(paths.length > 0 && paths.every(path => path.includes('/declared/') === (mode === 'declared')));
        assert.equal(calls.filter(call => call.name === 'subagent_fork').length, 1);
        const operations = mode === 'declared' ? ['message', 'continue', 'compact', 'continue', 'stop']
            : ['message', 'continue', 'compact', 'stop'];
        assert.equal(failedSends, mode === 'declared' ? 1 : 0);
        assert.deepEqual(calls.filter(call => call.name === 'subagent_send').map(call => call.args.operation), operations);
        assert.equal(paths.filter(path => path.endsWith('/subagent/send')).length, operations.length);
        assert.ok(responses.some(text => text.includes('[[truncated]]: false')));
        assert.ok(responses.every(text => !/\[\[(?:cursor|next|requests_truncated|answer_source)\]\]/.test(text)));
        assert.ok(responses.some(text => text.includes('offline child answer 🌻')));
        const parentState = readFileSync(`${sessionDir(ctx.config, parent.id)}/state/state.json`, 'utf8');
        assert.match(parentState, /delegation complete/);
        const state = JSON.parse(parentState);
        for (const name of ['subagent_fork', 'subagent_send', 'subagent_receive']) {
            assert.ok(state.tools.some(tool => tool.name === name));
        }
        await until(() => !existsSync(sessionDir(ctx.config, childId)), { timeout: 10000 });
        assert.equal(ctx.hub.transcripts.transcripts.has(childId), false);
        assert.equal((await ctx.hub.supervisor.stop(parent)).ok, true);
    });
