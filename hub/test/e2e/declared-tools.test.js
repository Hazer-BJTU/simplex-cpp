/** Exercise startup configuration, real approvals and the one-shot tool transport. */
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { it } from 'node:test';
import { stringify } from 'yaml';
import { renderSessionConfig, sessionDir, workerConfigPath } from '../../src/launch/config-render.ts';
import { e2eSkip, startE2eHub } from '../helpers/e2e.js';
import { connectWorker, until } from '../helpers/worker.js';

it('binds declared tools before the first run, settles before approval and only refreshes on restart',
    { skip: e2eSkip, timeout: 60000 }, async t => {
        const ctx = await startE2eHub();
        const panel = await connectWorker(ctx.wsBase + '/panel/ws');
        t.after(async () => {
            await panel.close();
            await ctx.hub.stop();
            rmSync(ctx.config.dataDir, { recursive: true, force: true });
        });
        const spec = { provider: 'mock', model: 'mock-auto' };
        const session = ctx.hub.registry.create('declarations', spec);
        const path = workerConfigPath(ctx.config, session.id);
        const { document } = renderSessionConfig({ config: ctx.config, sessionId: session.id, rawSpec: spec,
            endpoints: ctx.hub.supervisor.endpointsFor(session.id, session.token),
            mock: { baseUrl: ctx.hub.mock.baseUrl } });
        const empty = { type: 'object', properties: {}, additionalProperties: false };
        document.tools = { intrinsic: ['hub_remote_call'] };
        document.hub_remote_call.tools = [
            { name: 'inspect_session', description: 'Read session info.', route: 'session/info', argument_schema: empty },
            { builtin: 'plan' },
            { name: 'inspect_plan', description: 'Read the current plan.', route: 'plan',
                argument_schema: { ...empty, properties: {
                    operation: { type: 'string', description: 'Read the plan.', enum: ['read'], default: 'read' },
                } } },
            { name: 'future_tool', description: 'Call a future capability.', route: 'future/tool', argument_schema: empty },
        ];
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, stringify(document));

        const paths = [], requests = [];
        ctx.hub.toolHttp.server.on('upgrade', request => paths.push(request.url.split('?')[0]));
        let next;
        ctx.hub.mock.scenarioDelta = (_scenario, body) => {
            requests.push(body);
            if (!next || body.messages.at(-1).role === 'tool') return { text: 'done' };
            return { toolCall: { index: 0, id: 'call-' + requests.length, type: 'function',
                function: { name: next, arguments: '{}' } } };
        };
        const start = async () => {
            const started = await ctx.hub.supervisor.start(session);
            assert.equal(started.ok, true, started.error);
            await until(() => session.connected && session.workerCapabilities, { timeout: 15000 });
        };
        await start();
        panel.send({ type: 'subscribe', session: session.id });
        await panel.waitFor(m => m.type === 'subscribed');
        assert.deepEqual(paths, []);
        const run = async (request, name, decision = 'approved') => {
            next = name;
            const seen = panel.messages.length;
            panel.send({ type: 'input', session: session.id, request_id: request,
                content: [{ type: 'text', modality: 'text', raw: request }] });
            if (name) {
                const { confirmation } = await panel.waitFor((m) => m.type === 'confirmation' && m.open
                    && panel.messages.indexOf(m) >= seen, { timeout: 10000, label: 'tool approval' });
                assert.equal(confirmation.call.name, name);
                assert.deepEqual(confirmation.call.arguments, name === 'inspect_plan' ? { operation: 'read' } : {});
                panel.send({ type: 'confirmation', session: session.id,
                    confirmation_id: confirmation.confirmation_id, decision });
            }
            const { envelope } = await panel.waitFor(m => m.envelope?.event === 'run_finished'
                && m.envelope.request_id === request, { timeout: 15000 });
            assert.equal(envelope.data.status, 'completed');
            return requests.at(-1).messages.at(-1).content;
        };
        assert.match(await run('inspect', 'inspect_session'), /\[\[session_id\]\]: declarations/);
        const offered = (requests[0].tools ?? []).map(tool => tool.function.name);
        assert.deepEqual(offered, ['inspect_session', 'plan', 'inspect_plan', 'future_tool']);
        assert.doesNotMatch(JSON.stringify(requests[0]), /session\/info|future\/tool|subagent_fork/);

        // An edited startup document cannot change the live registry, even on the next run.
        document.hub_remote_call.tools = [];
        writeFileSync(path, stringify(document));
        await run('no', 'inspect_session', 'denied');
        assert.deepEqual(paths, ['/agent/declarations/tools/declared/session/info']);
        assert.match(await run('plan', 'inspect_plan'), /\[\[revision\]\]: 0/);
        assert.match(await run('unsupported', 'future_tool'), /not_implemented/);
        assert.deepEqual(paths, ['/agent/declarations/tools/declared/session/info',
            '/agent/declarations/tools/declared/plan', '/agent/declarations/tools/declared/future/tool']);
        assert.equal((await ctx.hub.supervisor.stop(session)).ok, true);
        await start();
        await run('after-restart');
        assert.deepEqual(requests.at(-1).tools ?? [], []);
        assert.equal(paths.length, 3);
    });

it('checks portable patterns and keeps numbers lossless through approval and the Hub handler',
    { skip: e2eSkip, timeout: 60000 }, async t => {
        const ctx = await startE2eHub();
        const panel = await connectWorker(ctx.wsBase + '/panel/ws');
        t.after(async () => {
            await panel.close();
            await ctx.hub.stop();
            rmSync(ctx.config.dataDir, { recursive: true, force: true });
        });
        const spec = { provider: 'mock', model: 'mock-auto' };
        const session = ctx.hub.registry.create('declared-values', spec);
        const { document } = renderSessionConfig({ config: ctx.config, sessionId: session.id, rawSpec: spec,
            endpoints: ctx.hub.supervisor.endpointsFor(session.id, session.token),
            mock: { baseUrl: ctx.hub.mock.baseUrl } });
        document.tools = { intrinsic: ['hub_remote_call'] };
        document.hub_remote_call.tools = [{
            name: 'review_values', description: 'Test the argument boundary.', route: 'subagent/receive',
            argument_schema: { type: 'object', properties: {
                n: { type: 'integer', description: 'Number.' },
                bounded: { type: 'integer', description: 'Count.', maximum: 10 },
                choice: { type: 'integer', description: 'Choice.', enum: [-1, 2] },
                letter: { type: 'string', description: 'Symbol.', pattern: '^.$', minLength: 1, maxLength: 1 },
                nested: { type: 'object', description: 'Nested.', properties: {
                    offset: { type: 'integer', description: 'Offset.', default: Number.MIN_SAFE_INTEGER },
                } },
            } },
        }];
        const path = workerConfigPath(ctx.config, session.id);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, stringify(document));
        const upgrades = [], received = [];
        ctx.hub.toolHttp.server.on('upgrade', () => upgrades.push(true));
        // Observe the arguments *after* the real Hub decoder and live-run authorization.
        ctx.hub.subagents.declared = async context => {
            received.push(context.request.arguments);
            return { content: { type: 'text', modality: 'text', raw: 'accepted' } };
        };
        let args;
        ctx.hub.mock.scenarioDelta = (_scenario, body) => body.messages.at(-1).role === 'tool'
            ? { text: 'done' }
            : { toolCall: { index: 0, id: 'call-' + ctx.hub.mock.requests.length, type: 'function',
                function: { name: 'review_values', arguments: args } } };
        const started = await ctx.hub.supervisor.start(session);
        assert.equal(started.ok, true, started.error);
        await until(() => session.connected && session.workerCapabilities, { timeout: 15000 });
        panel.send({ type: 'subscribe', session: session.id });
        await panel.waitFor(m => m.type === 'subscribed');
        let sequence = 0;
        async function run(raw, expected) {
            args = raw; // Keep unsafe decimal literals intact in the model's argument string.
            const id = 'request-' + ++sequence;
            const from = panel.messages.length;
            const finished = m => m.envelope?.event === 'run_finished' && m.envelope.request_id === id;
            panel.send({ type: 'input', session: session.id, request_id: id,
                content: [{ type: 'text', modality: 'text', raw: id }] });
            const first = await panel.waitFor(m => finished(m) || (m.type === 'confirmation' && m.open
                && panel.messages.indexOf(m) >= from), { timeout: 10000 });
            if (expected) {
                assert.deepEqual(first.confirmation?.call.arguments, expected);
                panel.send({ type: 'confirmation', session: session.id,
                    confirmation_id: first.confirmation.confirmation_id, decision: 'approved' });
            } else {
                assert.ok(finished(first), 'invalid call prompted for approval: ' + raw);
            }
            assert.equal((await panel.waitFor(finished, { timeout: 10000 })).envelope.data.status, 'completed');
            const state = JSON.parse(readFileSync(join(sessionDir(ctx.config, session.id), 'state/state.json'), 'utf8'));
            const [item] = state.turns.at(-1).agent_loop_step.flatMap(step => step.invoke_returns ?? []);
            if (expected) assert.deepEqual(item.invoke_return.query.arguments, expected);
            else assert.equal(item.invoke_return.extras.error.stage, 'argument_parse');
        }
        for (const raw of ['{"n":9007199254740993}', '{"bounded":9223372036854775808}',
            '{"choice":18446744073709551615}', '{"nested":{"offset":-9007199254740992}}', '{"letter":"好🐈"}',
            '{"letter":"\\u2028"}']) {
            await run(raw);
        }
        assert.equal(upgrades.length, 0);
        assert.deepEqual(received, []);
        const expected = { n: Number.MAX_SAFE_INTEGER, bounded: 10, choice: -1, letter: '🐈',
            nested: { offset: Number.MIN_SAFE_INTEGER } };
        await run('{"n":9007199254740991,"bounded":10,"choice":-1,"letter":"🐈","nested":{}}', expected);
        const symbol = { letter: '\u{20085}' };
        await run(JSON.stringify(symbol), symbol);
        assert.equal(upgrades.length, 2);
        assert.deepEqual(received, [expected, symbol]);
        // Internal pattern translation must never reach the provider.
        const { letter } = ctx.hub.mock.requests.at(-1).tools[0].function.parameters.properties;
        assert.equal(letter.pattern, '^.$');
        const matcher = new RegExp(letter.pattern, 'u');
        assert.equal(matcher.test(symbol.letter), true);
        assert.equal(matcher.test('\u2028'), false);
    });
