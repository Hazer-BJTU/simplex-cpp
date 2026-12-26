/** Real C++ driver, temporary vision exchange and desktop IPC, without a real desktop. */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { it } from 'node:test';
import { promisify } from 'node:util';
import { crc32 } from 'node:zlib';
import { parse, stringify } from 'yaml';
import { parseConfigText } from '../../src/config.ts';
import { ConfigurationStore } from '../../src/configurations/store.ts';
import { HubState } from '../../src/state/persist.ts';
import { readManagedSession } from '../../src/launch/managed-sessions.ts';
import { renderSessionConfig, sessionDir, workerConfigPath } from '../../src/launch/config-render.ts';
import { api, startE2eHub, e2eSkip, WORKER_BIN } from '../helpers/e2e.js';
import { connectWorker, until } from '../helpers/worker.js';
import { checkDesktop, fakeDesktop } from '../helpers/desktop.js';

function installTestScreen(t, root, large = false) {
    let png = readFileSync(new URL('../../../utils/fileio/test/fixtures/pixel.png', import.meta.url));
    if (large) {
        // A valid tEXt chunk puts this reply over the normal 256 KiB RPC limit.
        const chunk = Buffer.alloc(256 * 1024, 65);
        chunk.writeUInt32BE(chunk.length - 12);
        chunk.write('tEXtComment\0', 4);
        chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
        png = Buffer.concat([png.subarray(0, -12), chunk, png.subarray(-12)]);
    }
    const { install } = fakeDesktop(t, root, 1, 1);
    const events = join(root, 'desktop-events');
    install('robotjs', [
        'const record = data => require("node:fs").appendFileSync(' + JSON.stringify(events) + ', data);',
        'module.exports = { setXDisplayName() {}, getAccessibilityPermission: () => true,',
        'getScreenCapturePermission: () => true, getDisplays: () => [{isMain:true,x:0,y:0,width:1,height:1}],',
        'screen: {capture: () => ({width:1,height:1,byteWidth:4,bytesPerPixel:4,image:Buffer.alloc(4)})},',
        'scrollMouse: () => record("scroll"),',
        'moveMouse: (x,y) => record([x,y].join(",")), mouseClick: button => {',
        'record(button); if (button === "right") throw Error("private native detail"); } };',
    ].join('\n'));
    install('pngjs', 'exports.PNG = {sync:{write:()=>Buffer.from("' + png.toString('base64') + '","base64")}};');
    return { events, png };
}

for (const direct of [false, true]) it('rejects invalid desktop calls before approval in '
    + (direct ? 'direct' : 'reference') + ' mode', { skip: e2eSkip, timeout: 60000 }, async t => {
    const ctx = await startE2eHub({ computerUse: { enabled: true,
        allowedSessions: ['desktop'], permissions: { mouse: true } } });
    const panel = await connectWorker(ctx.wsBase + '/panel/ws');
    const root = ctx.config.dataDir;
    t.after(async () => {
        await panel.close();
        await ctx.hub.stop();
        rmSync(root, { recursive: true, force: true });
    });
    const { events } = installTestScreen(t, root);
    const spec = { provider: 'mock', model: 'mock-auto' };
    const session = ctx.hub.registry.create('desktop', spec);
    const { document } = renderSessionConfig({ config: ctx.config, sessionId: session.id, rawSpec: spec,
        endpoints: ctx.hub.supervisor.endpointsFor(session.id, session.token), mock: { baseUrl: ctx.hub.mock.baseUrl } });
    document.tools = { intrinsic: ['hub_remote_call'] };
    if (direct) document.providers[document.driver_model].endpoint.extras = { multimodal_tool_results: true };
    const file = direct ? 'computer-use-direct.yaml' : 'computer-use.yaml';
    document.hub_remote_call.tools = parse(readFileSync(new URL('../../schemas/' + file, import.meta.url), 'utf8'));
    const path = workerConfigPath(ctx.config, session.id);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(document));

    const invalid = [{ action: 'scroll', dy: 0 }, { action: 'move', x: 500, y: 500, button: 'left' },
        { action: 'click', x: 500, y: 500, hold_ms: 50 }];
    const valid = { action: 'scroll', dx: 0, dy: 2 };
    const regions = Array.from({ length: 5 }, (_, i) => ({ left: i * 200, top: 0, width: 200, height: 1000 }));
    const four = { regions: regions.slice(0, 4) };
    const steps = [...invalid, valid, { regions }, four];
    const replies = [], frames = [];
    ctx.hub.mock.scenarioDelta = (_, body) => {
        const last = body.messages.at(-1);
        if (last.role === 'tool') {
            const text = typeof last.content === 'string' ? last.content : last.content[0].text;
            replies.push(text);
            const frame = /\[\[frame_id\]\]: ([^\n]+)/.exec(text)?.[1];
            if (frame) frames.push(frame);
        }
        const index = replies.length;
        if (index > steps.length) return { text: 'done' };
        const args = index === 0 ? {} : { ...steps[index - 1], frame_id: frames.at(-1) };
        return { toolCall: { index: 0, id: 'call-' + index, type: 'function', function: {
            name: args.action ? 'computer_act' : 'computer_observe', arguments: JSON.stringify(args),
        } } };
    };
    const started = await ctx.hub.supervisor.start(session);
    assert.equal(started.ok, true, started.error);
    await until(() => session.connected && session.workerCapabilities, { timeout: 15000 });
    panel.send({ type: 'subscribe', session: session.id });
    await panel.waitFor(m => m.type === 'subscribed');
    panel.send({ type: 'input', session: session.id, request_id: 'validate',
        content: [{ type: 'text', modality: 'text', raw: 'validate' }] });
    const approvals = new Map();
    for (;;) {
        const msg = await panel.waitFor(m => m.envelope?.event === 'run_finished'
            || (m.type === 'confirmation' && m.open && !approvals.has(m.confirmation.confirmation_id)),
        { timeout: 15000 });
        if (msg.envelope) break;
        const { confirmation_id, call } = msg.confirmation;
        approvals.set(confirmation_id, call.arguments);
        panel.send({ type: 'confirmation', session: session.id, confirmation_id, decision: 'approved' });
    }
    assert.equal(new Set(frames).size, 3);
    assert.equal(replies.length, steps.length + 1);
    assert.deepEqual([...approvals.values()], [{ coordinate_space: 'normalized' },
        { ...valid, frame_id: frames[0], coordinate_space: 'normalized' },
        { ...four, frame_id: frames[1], coordinate_space: 'normalized' }]);
    assert.match(replies.at(-3), /\[\[input_dispatched\]\]: true/);
    assert.match(replies.at(-2), /one to four rectangles/);
    assert.match(replies.at(-1), /\[\[view_4_path\]\]:/);
    assert.equal(readFileSync(events, 'utf8'), 'scroll');
});

it('keeps PNGs in the auxiliary exchange, acts on a referenced frame and removes it on finish',
    { skip: e2eSkip, timeout: 60000 }, async t => {
        const ctx = await startE2eHub({ computerUse: { enabled: true,
            allowedSessions: ['desktop'], permissions: { mouse: true } } });
        const panel = await connectWorker(ctx.wsBase + '/panel/ws');
        const root = ctx.config.dataDir;
        t.after(async () => {
            await panel.close();
            await ctx.hub.stop();
            rmSync(root, { recursive: true, force: true });
        });
        const { png, events } = installTestScreen(t, root);
        const spec = { provider: 'mock', model: 'mock-auto' };
        const session = ctx.hub.registry.create('desktop', spec);
        const { document } = renderSessionConfig({ config: ctx.config, sessionId: session.id, rawSpec: spec,
            endpoints: ctx.hub.supervisor.endpointsFor(session.id, session.token),
            mock: { baseUrl: ctx.hub.mock.baseUrl } });
        document.tools = { intrinsic: ['hub_remote_call', 'modality_assist'] };
        document.modality_assist_model = 'mock';
        document.hub_remote_call.tools = parse(readFileSync(
            new URL('../../schemas/computer-use.yaml', import.meta.url), 'utf8'));
        const path = workerConfigPath(ctx.config, session.id);
        mkdirSync(dirname(path), { recursive: true });
        // Preserve string property names such as "y" for the YAML 1.1 worker.
        writeFileSync(path, JSON.stringify(document));

        const driver = [], vision = [];
        let frame, file;
        const call = (name, args) => ({ toolCall: { index: 0, id: 'call-' + driver.length,
            type: 'function', function: { name, arguments: JSON.stringify(args) } } });
        ctx.hub.mock.scenarioDelta = (_scenario, body) => {
            const last = body.messages.at(-1);
            if (Array.isArray(last.content) && last.content.some(part => part.type === 'image_url')) {
                vision.push(body);
                return { text: 'Target at (500,500).' };
            }
            driver.push(body);
            if (driver.length === 1) return call('computer_observe', {});
            if (driver.length === 2) {
                frame = /\[\[frame_id\]\]: ([^\n]+)/.exec(last.content)?.[1];
                file = /\[\[path\]\]: ([^\n]+)/.exec(last.content)?.[1];
                if (file) return call('modality_assist', { path: [file], request: 'Locate the target on a 0..1000 scale.' });
            }
            if (driver.length === 3 && last.content.includes('Target at')) {
                return call('computer_act', { action: 'scroll', dy: 1, x: 500, y: 500, frame_id: frame });
            }
            if (driver.length === 4) {
                return call('computer_act', { action: 'click', x: 500, y: 500, frame_id: frame,
                    wait_ms: 0, wait_for: { timeout_ms: 200, stable_ms: 50 } });
            }
            if (driver.length === 5) return call('computer_observe', {
                frame_id: frame, region: { left: 0, top: 0, width: 5, height: 5 },
            });
            if (driver.length === 6) {
                const next = /\[\[frame_id\]\]: ([^\n]+)/.exec(driver[4].messages.at(-1).content)?.[1];
                if (next) return call('computer_act', { action: 'click', button: 'right', x: 1000, y: 1000, frame_id: next });
            }
            return { text: 'done' };
        };
        const started = await ctx.hub.supervisor.start(session);
        assert.equal(started.ok, true, started.error);
        await until(() => session.connected && session.workerCapabilities, { timeout: 15000 });
        panel.send({ type: 'subscribe', session: session.id });
        await panel.waitFor(m => m.type === 'subscribed');
        panel.send({ type: 'input', session: session.id, request_id: 'look',
            content: [{ type: 'text', modality: 'text', raw: 'look' }] });
        const approvals = [];
        for (;;) {
            const message = await panel.waitFor(m => m.envelope?.event === 'run_finished'
                || (m.type === 'confirmation' && m.open && !approvals.includes(m.confirmation.confirmation_id)),
            { timeout: 15000 });
            if (message.envelope) break;
            assert.equal(message.confirmation.call.arguments.coordinate_space, 'normalized');
            approvals.push(message.confirmation.confirmation_id);
            panel.send({ type: 'confirmation', session: session.id,
                confirmation_id: message.confirmation.confirmation_id, decision: 'approved' });
        }
        assert.equal(approvals.length, 4, driver.at(-1)?.messages.at(-1)?.content);
        assert.match(driver[1].messages.at(-1).content, /\[\[coordinate_space\]\]: normalized/);
        assert.match(driver[1].messages.at(-1).content, /normalized integers.*\(1000,1000\)/);
        assert.equal(vision.length, 1);
        assert.equal(vision[0].messages.at(-1).role, 'user');
        assert.equal(vision[0].messages.at(-1).content[1].image_url.url, 'data:image/png;base64,' + png.toString('base64'));
        assert.equal(vision[0].tools, undefined);
        const saved = readFileSync(join(sessionDir(ctx.config, session.id), 'state/state.json'), 'utf8');
        assert.ok(saved.includes(frame));
        for (const content of [saved, JSON.stringify(driver), JSON.stringify(panel.messages)]) {
            assert.doesNotMatch(content, /data:image|iVBORw0KGgo/);
        }
        assert.match(driver[3].messages.at(-1).content, /Omit x and y/);
        const after = driver[4].messages.at(-1).content;
        assert.match(after, /\[\[wait_status\]\]: unchanged/);
        assert.match(after, /\[\[input_dispatched\]\]: true/);
        assert.match(after, /\[\[frame_id\]\]: frame-/);
        assert.ok(!after.includes(frame));
        assert.match(driver[5].messages.at(-1).content, /stale_frame.*new frame_id/);
        const uncertain = driver[6].messages.at(-1).content;
        assert.match(uncertain, /delivery_unknown/);
        assert.match(uncertain, /input may already have occurred/i);
        assert.match(uncertain, /observe.*before/i);
        assert.doesNotMatch(uncertain, /child|private native detail/i);
        assert.equal(readFileSync(events, 'utf8'), '0,0left0,0right');
        assert.equal(existsSync(file), false);
    });

it('refuses standalone direct desktop tools before starting a driver without image tool support',
    { skip: e2eSkip, timeout: 20000 }, async t => {
        const root = mkdtempSync(join(tmpdir(), 'simplex-direct-disabled-'));
        t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
        const path = join(root, 'worker.yaml');
        const desktop = parse(readFileSync(new URL('../../schemas/computer-use-direct.yaml', import.meta.url), 'utf8'));
        writeFileSync(path, JSON.stringify({
            providers: { driver: { plugin: 'deepseek', model: 'mock-auto', endpoint: {
                base_url: 'http://127.0.0.1:1', auth: { scheme: 'none' },
            } } },
            driver_model: 'driver',
            tools: { intrinsic: ['hub_remote_call'] },
            client: { endpoint: 'ws://127.0.0.1:1/events' },
            hub_remote_call: { endpoint: 'ws://127.0.0.1:1/tools', tools: desktop },
        }));
        await assert.rejects(promisify(execFile)(WORKER_BIN, ['--config', path, '--session', 'direct'],
            { cwd: root, timeout: 10000, windowsHide: true }), error => {
            assert.match(error.stderr, /multimodal_tool_results/);
            return true;
        });
    });

for (const trim of [false, true]) it(trim
    ? 'persists image placeholders and only replays the retained tool image after restart'
    : 'returns cached images directly and replays them from SQLite after revocation and restart',
    { skip: e2eSkip, timeout: 60000 }, async t => {
        const ctx = await startE2eHub({ computerUse: { enabled: true, authorization: 'session',
            permissions: { mouse: true } } });
        const panel = await connectWorker(ctx.wsBase + '/panel/ws');
        const target = mkdtempSync(join(tmpdir(), 'simplex-direct-worker-'));
        const root = ctx.config.dataDir;
        t.after(async () => {
            await panel.close();
            await ctx.hub.stop();
            for (const dir of [target, root]) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
        });
        const store = new ConfigurationStore(ctx.config);
        const launch = parseConfigText(store.read('launch', 'local').text, 'local.jsonc');
        launch.management.executable = join(dirname(WORKER_BIN), process.platform === 'win32' ? 'simplex.exe' : 'simplex');
        launch.management.root = target;
        store.save('launch', 'direct', JSON.stringify(launch), null);
        const guide = readFileSync(new URL('../../../docs/deployment/computer-use.md', import.meta.url), 'utf8')
            .replaceAll('\r\n', '\n');
        const worker = parse(guide.split('## Direct tool return')[1].split('```yaml\n')[1].split('```')[0]);
        assert.equal(worker.modality_assist_model, undefined);
        const { png, events } = installTestScreen(t, root, true);
        const image = 'data:image/png;base64,' + png.toString('base64');
        if (trim) {
            worker.worker = { ...worker.worker, multimodal_trimming: { max_bytes: 2 * Buffer.byteLength(image) } };
        }
        Object.assign(worker.providers[worker.driver_model].endpoint,
            { base_url: ctx.hub.mock.baseUrl, auth: { scheme: 'none' } });
        store.save('worker', 'direct', stringify(worker), null);
        const spec = { launchConfig: 'direct', workerConfig: 'direct' };
        const created = await api(ctx.base, '/api/sessions', { method: 'POST', body: {
            session: 'direct', spec, computerUse: { observe: true, mouse: true, keyboard: false },
        } });
        assert.equal(created.status, 201, created.body.message);
        const session = ctx.hub.registry.require('direct');
        const requests = [], files = [];
        const call = (name, args) => ({ toolCall: { index: 0, id: 'call-' + requests.length,
            type: 'function', function: { name, arguments: JSON.stringify(args) } } });
        ctx.hub.mock.scenarioDelta = (_, body) => {
            requests.push(body);
            if (requests.length === 1) return call('computer_observe', {});
            const last = body.messages.at(-1);
            if (last.role !== 'tool') return { text: 'restored' };
            const text = last.content[0]?.text ?? '';
            const frame_id = /\[\[frame_id\]\]: ([^\n]+)/.exec(text)?.[1];
            const path = /\[\[path\]\]: ([^\n]+)/.exec(text)?.[1];
            if (path && existsSync(path) && readFileSync(path).equals(png)) files.push(path);
            if (frame_id && requests.length === 2) {
                const region = { left: 250, top: 250, width: 500, height: 500 };
                return call('computer_observe', trim ? { frame_id, region }
                    : { frame_id, regions: [region, { ...region, left: 0 }] });
            }
            if (frame_id && requests.length === 3) {
                for (const match of text.matchAll(/\[\[view_\d+_path\]\]: ([^\n]+)/g)) {
                    if (existsSync(match[1]) && readFileSync(match[1]).equals(png)) files.push(match[1]);
                }
                return call('computer_act', { frame_id, action: 'click', x: 500, y: 500, ...(trim ? {} : { view_id: 2 }) });
            }
            return { text: 'done' };
        };
        const start = async () => {
            const started = await ctx.hub.supervisor.start(session);
            assert.equal(started.ok, true, started.error);
            await until(() => session.connected && session.workerCapabilities, { timeout: 15000 });
            assert.ok(session.workerCapabilities.names.includes('direct-tool-images'));
        };
        await start();
        panel.send({ type: 'subscribe', session: session.id });
        await panel.waitFor(m => m.type === 'subscribed');
        const run = request_id => panel.send({ type: 'input', session: session.id, request_id,
            content: [{ type: 'text', modality: 'text', raw: request_id }] });
        run('look');
        const approved = new Set();
        for (;;) {
            const msg = await panel.waitFor(m => m.envelope?.event === 'run_finished'
                || (m.type === 'confirmation' && m.open && !approved.has(m.confirmation.confirmation_id)),
            { timeout: 15000 });
            if (msg.envelope) break;
            approved.add(msg.confirmation.confirmation_id);
            panel.send({ type: 'confirmation', session: session.id,
                confirmation_id: msg.confirmation.confirmation_id, decision: 'approved' });
        }
        assert.equal(approved.size, 3);
        assert.equal(requests.length, 4);
        assert.equal(new Set(files).size, trim ? 3 : 5);
        await until(() => files.every(path => !existsSync(path)));
        assert.equal(readFileSync(events, 'utf8'), '0,0left');
        assert.doesNotMatch(JSON.stringify(requests[0].tools), /modality_assist/);
        assert.doesNotMatch(JSON.stringify(panel.messages), /data:image|iVBORw0KGgo/);
        for (const [i, body] of requests.slice(1).entries()) {
            const last = body.messages.at(-1);
            assert.equal(body.multimodal_tool_results, undefined);
            assert.equal(last.role, 'tool');
            assert.equal(last.tool_call_id, 'call-' + (i + 1));
            const count = !trim && i === 1 ? 3 : 1;
            assert.deepEqual(last.content.map(part => part.type), ['text', ...Array(count).fill('image_url')]);
            assert.match(last.content[0].text, /cached PNG/);
            assert.doesNotMatch(last.content[0].text, /modality_assist|base64/);
            assert.ok(last.content.slice(1).every(part => part.image_url.url === image));
        }
        assert.match(requests[3].messages.at(-1).content[0].text, /\[\[input_dispatched\]\]: true/);
        const toolMessages = body => body.messages.filter(m => m.role === 'tool');
        assert.ok(toolMessages(requests[2]).every(m => m.content[1].image_url.url === image));
        const sent = toolMessages(requests[3]);
        assert.equal(sent.length, 3);
        const saved = await api(ctx.base, '/api/sessions/direct/snapshot');
        assert.equal(saved.body.backend, 'sqlite');
        const { stdout } = await checkDesktop(ctx, session, 'direct');
        assert.deepEqual(stdout.trim().split(/\r?\n/), ['computer_observe present', 'computer_act present']);
        const records = saved.body.state.turns[0].agent_loop_step.flatMap(step => step.invoke_returns ?? []);
        assert.equal(records.length, 3);
        for (const [i, record] of records.entries()) {
            assert.equal(record.invoke_return.output.raw, record.content[0].raw);
            assert.equal(sent[i].tool_call_id, 'call-' + (i + 1));
            if (trim && i < 2) {
                assert.equal(record.content[1].modality, 'text');
                assert.match(record.content[1].raw, /Image removed from tool history/);
                assert.doesNotMatch(JSON.stringify(record), /data:image/);
                assert.equal(sent[i].content, record.content[0].raw + record.content[1].raw);
            } else {
                assert.ok(record.content[1].raw === image);
                const count = !trim && i === 1 ? 3 : 1;
                assert.equal(record.content.length, count + 1);
                assert.equal(JSON.stringify(record).split('data:image/png;base64,').length, count + 1);
                assert.ok(sent[i].content[1].image_url.url === image);
            }
        }
        assert.equal((await ctx.hub.supervisor.stop(session)).ok, true);
        await until(() => !session.connected && !session.process?.describe().process_group_cleanup_pending);
        const check = await api(ctx.base, '/api/configurations/computer-use', {
            method: 'POST', body: { session: session.id },
        });
        assert.deepEqual(check.body, { deliveryMode: 'direct' });
        const off = { observe: false, mouse: false, keyboard: false };
        const revoked = await api(ctx.base, '/api/sessions/direct/computer-use', { method: 'PUT', body: {
            revision: created.body.session.computer_use.revision, computerUse: off,
        } });
        assert.equal(revoked.status, 200, revoked.body.message);
        assert.deepEqual(revoked.body.session.computer_use.access, off);
        await start();
        run('again');
        const { envelope } = await panel.waitFor(m => m.envelope?.event === 'run_finished' && m.envelope.request_id === 'again',
            { timeout: 15000 });
        assert.equal(envelope.data.status, 'completed');
        assert.equal(requests.length, 5);
        assert.doesNotMatch(JSON.stringify(panel.messages), /data:image|iVBORw0KGgo/);
        const replay = toolMessages(requests.at(-1));
        assert.deepEqual(replay, sent);
        assert.equal(readFileSync(events, 'utf8'), '0,0left');
    });

it('launches the normal worker when a failed desktop creation is retried without profile selectors',
    { skip: e2eSkip, timeout: 60000 }, async t => {
        const ctx = await startE2eHub({ computerUse: { enabled: true, authorization: 'session' } });
        const target = mkdtempSync(join(tmpdir(), 'simplex-unused-target-'));
        const panel = await connectWorker(ctx.wsBase + '/panel/ws');
        t.after(async () => {
            await panel.close();
            await ctx.hub.stop();
            for (const dir of [target, ctx.config.dataDir]) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
        });
        const store = new ConfigurationStore(ctx.config);
        const launch = parseConfigText(store.read('launch', 'local').text, 'local.jsonc');
        launch.management.executable = join(dirname(WORKER_BIN), process.platform === 'win32' ? 'simplex.exe' : 'simplex');
        launch.management.root = target;
        store.save('launch', 'unused', JSON.stringify(launch), null);
        store.save('worker', 'desktop', store.read('worker', 'default').text
            + '\nhub_remote_call:\n  endpoint: "{{hub.tools_endpoint}}"\n  tools: [{schema_file: computer-use.yaml}]\n', null);
        t.mock.method(HubState.prototype, 'save', () => false, { times: 1 });
        const failed = await api(ctx.base, '/api/sessions', { method: 'POST', body: {
            session: 'retry', spec: { launchConfig: 'unused', workerConfig: 'desktop' },
            computerUse: { observe: true, mouse: false, keyboard: false },
        } });
        assert.equal(failed.status, 500);
        const retry = await api(ctx.base, '/api/sessions', { method: 'POST', body: { session: 'retry' } });
        assert.equal(retry.status, 201);
        assert.deepEqual(retry.body.session.spec, {});
        const session = ctx.hub.registry.require('retry');
        const started = await ctx.hub.supervisor.start(session, { provider: 'mock', model: 'mock-auto' });
        assert.equal(started.ok, true, started.error);
        await until(() => session.connected && session.identity.state === 'live', { timeout: 15000 });
        assert.equal(readManagedSession(ctx.config, session.id), null);
        let tools;
        ctx.hub.mock.scenarioDelta = (_, body) => {
            tools = body.tools.map(tool => tool.function.name);
            return { text: 'ready' };
        };
        panel.send({ type: 'subscribe', session: session.id });
        await panel.waitFor(m => m.type === 'subscribed');
        panel.send({ type: 'input', session: session.id, request_id: 'retry',
            content: [{ type: 'text', modality: 'text', raw: 'ready' }] });
        await panel.waitFor(m => m.envelope?.event === 'run_finished', { timeout: 15000 });
        assert.ok(tools.includes('plan'));
        assert.ok(!tools.includes('computer_observe') && !tools.includes('computer_act'));
    });

it('runs the documented observation-only setup and catalogue check on a managed worker',
    { skip: e2eSkip, timeout: 60000 }, async t => {
        const guide = readFileSync(new URL('../../../docs/deployment/computer-use.md', import.meta.url), 'utf8')
            .replaceAll('\r\n', '\n');
        const block = lang => guide.split('```' + lang + '\n')[1].split('```')[0];
        const ctx = await startE2eHub(JSON.parse(block('json')));
        const target = mkdtempSync(join(tmpdir(), 'simplex-desktop-worker-'));
        const panel = await connectWorker(ctx.wsBase + '/panel/ws');
        const root = ctx.config.dataDir;
        t.after(async () => {
            await panel.close();
            await ctx.hub.stop();
            for (const dir of [target, root]) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
        });
        const store = new ConfigurationStore(ctx.config);
        const yaml = block('yaml');
        store.validate('worker', yaml);
        const worker = parse(yaml);
        assert.deepEqual(worker.hub_remote_call.tools.slice(5), [{ schema_file: 'computer-use.yaml' }]);
        // Keep the documented roles, declarations, endpoints and SQLite policy.
        // Only provider connections are redirected to the offline model.
        for (const provider of Object.values(worker.providers)) {
            provider.endpoint = { base_url: ctx.hub.mock.baseUrl, auth: { scheme: 'none' } };
        }
        const launch = parseConfigText(store.read('launch', 'local').text, 'local.jsonc');
        launch.management.executable = join(dirname(WORKER_BIN), process.platform === 'win32' ? 'simplex.exe' : 'simplex');
        launch.management.root = target;
        store.save('worker', 'observe', stringify(worker), null);
        store.save('launch', 'observe', JSON.stringify(launch), null);
        const created = await api(ctx.base, '/api/sessions', { method: 'POST', body: {
            session: 'desktop', spec: { launchConfig: 'observe', workerConfig: 'observe' },
            computerUse: { observe: true, mouse: false, keyboard: false },
        } });
        assert.equal(created.status, 201);
        assert.deepEqual(created.body.session.computer_use.access, { observe: true, mouse: false, keyboard: false });
        const session = ctx.hub.registry.require('desktop');
        const snapshot = parse(readFileSync(workerConfigPath(ctx.config, session.id), 'utf8'));
        const desktop = parse(readFileSync(new URL('../../schemas/computer-use.yaml', import.meta.url), 'utf8'));
        assert.deepEqual(snapshot.hub_remote_call.tools, [...worker.hub_remote_call.tools.slice(0, 5), ...desktop]);

        const { png, events } = installTestScreen(t, root);
        const driver = [], vision = [];
        ctx.hub.mock.scenarioDelta = (_scenario, body) => {
            const last = body.messages.at(-1);
            if (Array.isArray(last.content) && last.content.some(part => part.type === 'image_url')) {
                vision.push(body);
                return { text: 'test word' };
            }
            driver.push(body);
            const call = (name, args) => ({ toolCall: { index: 0, id: 'call-' + driver.length,
                type: 'function', function: { name, arguments: JSON.stringify(args) } } });
            if (driver.length === 2) return call('computer_observe', {});
            if (driver.length === 3) {
                const frame_id = /\[\[frame_id\]\]: ([^\n]+)/.exec(last.content)?.[1];
                if (frame_id) return call('computer_observe', { frame_id, regions: [
                    { left: 0, top: 0, width: 1000, height: 200 },
                    { left: 0, top: 800, width: 1000, height: 200 },
                ] });
            }
            if (driver.length === 4) {
                const paths = [...last.content.matchAll(/\[\[view_\d+_path\]\]: ([^\n]+)/g)].map(match => match[1]);
                if (paths.length === 2) return call('modality_assist', { path: paths, request: 'Read the word.' });
            }
            return { text: 'ready' };
        };
        const started = await ctx.hub.supervisor.start(session);
        assert.equal(started.ok, true, started.error);
        await until(() => session.connected && session.workerCapabilities, { timeout: 15000 });
        panel.send({ type: 'subscribe', session: session.id });
        await panel.waitFor(m => m.type === 'subscribed');
        const run = id => {
            panel.send({ type: 'input', session: session.id, request_id: id,
                content: [{ type: 'text', modality: 'text', raw: id }] });
            return panel.waitFor(m => m.envelope?.event === 'run_finished' && m.envelope.request_id === id,
                { timeout: 15000 });
        };
        await run('ready');
        const names = driver[0].tools.map(tool => tool.function.name);
        for (const name of ['computer_observe', 'computer_act', 'modality_assist']) assert.ok(names.includes(name));
        assert.doesNotMatch(JSON.stringify(driver[0].tools), /schema_file|computer-use\.yaml/);
        const { stdout } = await checkDesktop(ctx, session);
        assert.deepEqual(stdout.trim().split(/\r?\n/),
            ['computer_observe present', 'computer_act present', 'modality_assist present']);
        const observed = run('observe');
        const seen = new Set();
        while (seen.size < 2) {
            const { confirmation } = await panel.waitFor(m => m.type === 'confirmation' && m.open
                && !seen.has(m.confirmation.confirmation_id), { timeout: 10000 });
            assert.equal(confirmation.call.name, 'computer_observe');
            seen.add(confirmation.confirmation_id);
            panel.send({ type: 'confirmation', session: session.id,
                confirmation_id: confirmation.confirmation_id, decision: 'approved' });
        }
        await observed;
        assert.equal(vision.length, 1);
        const dataUrl = 'data:image/png;base64,' + png.toString('base64');
        assert.deepEqual(vision[0].messages.at(-1).content.slice(1).map(part => part.image_url.url), [dataUrl, dataUrl]);
        assert.ok(!existsSync(events));
        assert.match(driver.at(-1).messages.at(-1).content, /test word/);

        const url = '/api/sessions/desktop/computer-use';
        const grant = { revision: created.body.session.computer_use.revision,
            computerUse: { observe: true, mouse: true, keyboard: false } };
        assert.equal((await api(ctx.base, url, { method: 'PUT', body: grant })).status, 409);
        const stopped = await ctx.hub.supervisor.stop(session);
        assert.equal(stopped.ok, true);
        // On Windows the root can exit before the Job is confirmed empty.
        await until(() => !session.connected && !session.process?.describe().process_group_cleanup_pending);
        // The manager is now bound. Editing the Hub-local copy cannot change the worker's tools.
        const before = store.read('worker', 'default').text;
        writeFileSync(workerConfigPath(ctx.config, session.id), before);
        const checked = await api(ctx.base, '/api/configurations/computer-use', {
            method: 'POST', body: { session: session.id },
        });
        assert.equal(checked.status, 200);
        assert.deepEqual(checked.body, { deliveryMode: 'reference' });
        const edited = await api(ctx.base, url, { method: 'PUT', body: grant });
        assert.equal(edited.status, 200, edited.body.message);
        assert.deepEqual(edited.body.session.computer_use.access, grant.computerUse);
        assert.equal(readFileSync(workerConfigPath(ctx.config, session.id), 'utf8'), before);
        const restarted = await ctx.hub.supervisor.start(session);
        assert.equal(restarted.ok, true, restarted.error);
        await until(() => session.connected && session.identity.state === 'live', { timeout: 15000 });
        assert.deepEqual(session.computerUse, grant.computerUse);
        await run('restarted');
        assert.ok(driver.at(-1).tools.some(tool => tool.function.name === 'computer_act'));
    });
