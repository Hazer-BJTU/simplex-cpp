import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { it } from 'node:test';
import Ajv from 'ajv';
import { parse } from 'yaml';
import { loadConfig, parseConfigText, validateConfig } from '../src/config.ts';
import { ConfigurationStore, launchDocument } from '../src/configurations/store.ts';
import { snapshotConfigs } from '../src/configurations/session.ts';
import { ComputerService } from '../src/computer/service.ts';
import { clearOrphans, ScreenshotCleanup, screenshotRoot, workerDirectory } from '../src/computer/screenshots.ts';
import { robotDesktop } from '../src/computer/desktop.ts';
import { ToolFailure } from '../src/worker/tool-context.ts';
import { x11Layout } from '../src/computer/display.ts';
import { input, observation } from '../src/computer/operations.ts';
import { fakeDesktop, output, report } from './helpers/desktop.js';
import { createLogger } from '../src/log.ts';
import { startTestHub, testConfig } from './helpers/hub.js';
import { connectWorker, until, workerEvent } from './helpers/worker.js';

const policy = { enabled: true, allowedSessions: ['one', 'two'], permissions: { mouse: true, keyboard: true } };
const desktop = { x: -800, y: 20, width: 800, height: 600 };

it('validates desktop coordinates, crop pairs and scroll fields before approval in either mode', () => {
    const load = suffix => parse(readFileSync(new URL('../schemas/computer-use' + suffix + '.yaml', import.meta.url),
        'utf8')).map(tool => tool.argument_schema);
    const schemas = load('');
    assert.deepEqual(load('-direct'), schemas);
    const [observe, act] = schemas.map(schema => new Ajv({ strict: false }).compile(schema));
    const frame_id = 'latest', region = { left: 10, top: 20, width: 50, height: 100 };
    assert.ok(observe({}) && observe({ frame_id, region }));
    assert.ok(!observe({ frame_id }) && !observe({ region }));
    assert.ok(observe({ frame_id, regions: Array(4).fill(region) }));
    assert.ok(!observe({ frame_id, regions: Array(5).fill(region) }));
    for (const delta of [{ dx: 1 }, { dx: -1 }, { dy: -2 }, { dx: 0, dy: 2 }, { dx: -20, dy: 0 }]) {
        const scroll = { frame_id, action: 'scroll', ...delta };
        assert.ok(act(scroll));
        assert.ok(!act({ ...scroll, x: 500 }) && !act({ ...scroll, y: 500 }));
    }
    for (const delta of [{}, { dx: 0 }, { dy: 0 }, { dx: 0, dy: 0 }]) {
        assert.ok(!act({ frame_id, action: 'scroll', ...delta }));
    }
    const fields = { x: 50, y: 60, button: 'left', dx: 2, dy: 1, key: 'a', modifiers: ['shift'], hold_ms: 50, text: 'abc' };
    for (const [action, allowed] of Object.entries({
        move: ['x', 'y'], click: ['x', 'y', 'button'], double_click: ['x', 'y', 'button'],
        scroll: ['dx', 'dy'], key: ['key', 'modifiers', 'hold_ms'], type: ['text'],
    })) {
        const args = { frame_id, action, ...Object.fromEntries(allowed.map(k => [k, fields[k]])) };
        assert.ok(act(args), action);
        for (const [k, v] of Object.entries(fields)) {
            if (!allowed.includes(k)) assert.ok(!act({ ...args, [k]: v }), action + ' with ' + k);
        }
    }
    assert.ok(!act({ frame_id, action: 'move', x: 1010, y: 50 }));
});

function fixture(t, options = {}, implementation) {
    const config = testConfig({ computerUse: { ...policy, ...options } });
    const calls = [];
    const service = new ComputerService(config, createLogger({ level: 'silent' }),
        implementation ?? (async (job, signal, validate, sent) => {
            validate();
            calls.push(job);
            if (job.input) sent();
            const bounds = job.region ?? desktop;
            return { width: Math.ceil(bounds.width / 2), height: Math.ceil(bounds.height / 2), bounds, layout: 'main',
                sampledAt: Date.now(), png: Buffer.from('test') };
        }));
    t.after(async () => {
        await service.close();
        rmSync(config.dataDir, { recursive: true, force: true });
    });
    service.start();

    function client(id, kind = 'ordinary', computerUse) {
        const lifetime = new AbortController();
        const caller = { id, kind, computerUse, runSignal: () => lifetime.signal };
        const call = async (act, args, signal = new AbortController().signal) => {
            const result = await service.execute({ caller, request: { arguments: args }, signal, validate() {} }, act);
            return Object.fromEntries(result.records[0].fields.map(({ name, value }) => [name, value]));
        };
        return {
            observe: (args = {}) => call(false, args),
            act: (frame_id, args, signal) => call(true, { frame_id, ...args }, signal),
            finish: () => lifetime.abort(),
        };
    }
    return { config, service, calls, client, ...client('one') };
}

it('denies disabled desktop RPCs through the live authenticated transport', async t => {
    const { hub, config } = await startTestHub();
    const session = hub.registry.create('one', {});
    const endpoints = hub.supervisor.endpointsFor(session.id, session.token);
    const events = await connectWorker(endpoints.events);
    t.after(async () => {
        await events.close();
        await hub.stop();
        rmSync(config.dataDir, { recursive: true, force: true });
    });
    events.send(workerEvent({ session: session.id, runId: 'r1', event: 'input_admitted' }));
    for (const op of ['observe', 'act', 'observe-direct', 'act-direct']) {
        const url = new URL(endpoints.tools);
        url.pathname += '/declared/computer/' + op;
        const peer = await connectWorker(url.href);
        peer.send({ type: 'tool_request', data: { worker_id: 'worker-1', run_id: 'r1',
            session_id: 'one', request_id: op, arguments: {} } });
        const { data } = await peer.waitFor(m => m.type === 'tool_response');
        assert.equal(data.error.code, 'computer_disabled');
        await peer.waitForClose();
    }
    assert.equal(existsSync(screenshotRoot(config)), false);
});

it('requires direct image support on the current connection and keeps reference tools usable', async t => {
    const { hub, config } = await startTestHub({ computerUse: policy });
    const { captures, events } = installNativeFixture(t, config.dataDir, 4, 4, '');
    const session = hub.registry.create('one', {});
    const endpoints = hub.supervisor.endpointsFor(session.id, session.token);
    let worker = await connectWorker(endpoints.events);
    t.after(async () => {
        await worker.close();
        await hub.stop();
        rmSync(config.dataDir, { recursive: true, force: true });
    });
    worker.send(workerEvent({ session: session.id, event: 'ready', data: { capabilities: ['direct-tool-images'] } }));
    await until(() => session.workerCapabilities?.names.includes('direct-tool-images'));
    await worker.close();
    await until(() => !session.connected);
    worker = await connectWorker(endpoints.events);
    worker.send(workerEvent({ session: session.id, sequence: 2, runId: 'r1', event: 'input_admitted' }));
    await until(() => session.activeRunId === 'r1');
    const call = async (op, args = {}) => {
        const url = new URL(endpoints.tools);
        url.pathname += '/declared/computer/' + op;
        const peer = await connectWorker(url.href);
        peer.send({ type: 'tool_request', data: { worker_id: 'worker-1', run_id: 'r1', session_id: session.id,
            request_id: op, arguments: args } });
        const { data } = await peer.waitFor(m => m.type === 'tool_response', { timeout: 5000 });
        await peer.waitForClose();
        return data;
    };
    const unsupported = 'upgrade_worker_for_direct_screenshots';
    assert.equal((await call('observe-direct')).error?.code, unsupported);
    const capabilities = ['session-history', 'context-compact', 'auto-compact', 'answer-pages'];
    worker.send(workerEvent({ session: session.id, sequence: 3, runId: 'r1', data: { active: true, capabilities } }));
    await until(() => session.workerCapabilities?.names.includes('answer-pages'));
    for (const op of ['observe-direct', 'act-direct']) {
        const reply = await call(op);
        assert.equal(reply.error?.code, unsupported);
        assert.match(reply.error.message, /upgrade.*computer-use\.yaml/i);
    }
    assert.equal(existsSync(captures), false);
    assert.equal(existsSync(events), false);
    const observed = await call('observe');
    const frame_id = observed.result.records[0].fields.find(f => f.name === 'frame_id').value;
    assert.equal((await call('act', { frame_id, action: 'move', x: 1, y: 2 })).status, 'succeeded');
    assert.equal(readFileSync(events, 'utf8'), '1,2');
});

it('only direct desktop replies can exceed 256 KiB and the assembled reply stays bounded', async t => {
    const { hub, config } = await startTestHub({ computerUse: policy });
    const session = hub.registry.create('one', {});
    const endpoints = hub.supervisor.endpointsFor(session.id, session.token);
    const events = await connectWorker(endpoints.events);
    t.after(async () => {
        await events.close();
        await hub.stop();
        rmSync(config.dataDir, { recursive: true, force: true });
    });
    events.send(workerEvent({ session: session.id, runId: 'r1', event: 'input_admitted' }));
    const size = 256 * 1024;
    t.mock.method(ComputerService.prototype, 'execute', async ({ request }) => ({
        content: { type: 'text', modality: 'text', raw: 'x'.repeat(request.arguments.bytes) },
    }));
    for (const [op, bytes, allowed] of [['observe', size, false], ['act', size, false],
        ['observe-direct', size, true], ['act-direct', size, true], ['observe-direct', 12 * 1024 * 1024, false]]) {
        const url = new URL(endpoints.tools);
        url.pathname += '/declared/computer/' + op;
        const peer = await connectWorker(url.href);
        peer.send({ type: 'tool_request', data: { worker_id: 'worker-1', run_id: 'r1', session_id: 'one',
            request_id: op + bytes, arguments: { bytes } } });
        const { data } = await peer.waitFor(m => m.type === 'tool_response');
        if (allowed) assert.equal(data.result.content.raw.length, size);
        else assert.equal(data.error.code, 'result_too_large');
        await peer.waitForClose();
    }
});

it('direct frames keep their cache and delivery mode, including after a failed follow-up capture', async t => {
    const { service } = fixture(t, {}, async (job, signal, validate, sent) => {
        validate();
        if (job.input) { sent(); throw Error('failed to capture'); }
        return { bounds: desktop, width: 400, height: 300, sampledAt: Date.now(), layout: 'test', png: Buffer.from('png') };
    });
    const run = new AbortController();
    const caller = { id: 'one', kind: 'ordinary', runSignal: () => run.signal,
        workerCapabilities: { workerId: 'worker-1', names: ['direct-tool-images'] } };
    const call = (route, args) => service.execute({
        caller, route: 'declared/computer/' + route, signal: run.signal, validate() {},
        request: { worker_id: 'worker-1', arguments: { coordinate_space: 'normalized', ...args } },
    }, route.startsWith('act'));
    const { content } = await call('observe-direct', {});
    const file = /\[\[path\]\]: (.+)/.exec(content.raw)[1];
    const frame_id = /\[\[frame_id\]\]: (.+)/.exec(content.raw)[1];
    assert.deepEqual(content.extras['simplex.additional_content'], [{ type: 'external_ref', modality: 'image',
        raw: 'data:image/png;base64,' + readFileSync(file).toString('base64') }]);
    assert.doesNotMatch(content.raw, /modality_assist/);
    const args = { frame_id, action: 'move', x: 500, y: 500 };
    caller.workerCapabilities.workerId = 'another-worker';
    await assert.rejects(call('act-direct', args), { code: 'upgrade_worker_for_direct_screenshots' });
    caller.workerCapabilities.workerId = 'worker-1';
    await assert.rejects(call('act', args), { code: 'invalid_arguments' });
    await assert.rejects(call('observe', { frame_id, region: { left: 0, top: 0, width: 2, height: 2 } }),
        { code: 'invalid_arguments' });
    const outcome = await call('act-direct', args);
    assert.equal(outcome.content, undefined);
    const fields = Object.fromEntries(outcome.records[0].fields.map(f => [f.name, f.value]));
    assert.equal(fields.input_dispatched, true);
    assert.equal(fields.screenshot_available, false);
    await assert.rejects(call('act-direct', args), { code: 'stale_frame' });
    assert.ok(!existsSync(file));
});

it('binds immutable captures to one run and maps a crop on a negative-origin desktop', async t => {
    const { observe, act, calls, finish, client } = fixture(t);
    const first = await observe();
    const second = client('two');
    assert.equal(readFileSync(first.path, 'utf8'), 'test');
    assert.equal(first.width, 400);
    assert.equal(first.coordinate_space, 'pixels');
    await assert.rejects(act(first.frame_id, { action: 'move', coordinate_space: 'normalized', x: 1, y: 2 }),
        { code: 'invalid_arguments' });
    await assert.rejects(second.observe(), { code: 'desktop_busy' });
    await assert.rejects(client('one').act(first.frame_id, { action: 'move', x: 1, y: 2 }), { code: 'desktop_busy' });
    await assert.rejects(observe({ frame_id: first.frame_id,
        region: { left: 399, top: 0, width: 2, height: 1 } }), { code: 'invalid_arguments' });
    const crop = await observe({ frame_id: first.frame_id,
        region: { left: 10, top: 5, width: 100, height: 50 } });
    assert.deepEqual(calls[1].region, { x: -780, y: 30, width: 200, height: 100 });
    const click = { action: 'click', x: 99, y: 49 };
    await assert.rejects(act(first.frame_id, click), { code: 'stale_frame' });
    const next = await act(crop.frame_id, click);
    assert.equal(next.input_dispatched, true);
    assert.deepEqual(calls[2].input, { action: 'click', x: -581, y: 129, button: 'left' });
    await assert.rejects(act(crop.frame_id, click), { code: 'stale_frame' });
    assert.equal(calls.length, 3);
    assert.notEqual(first.path, next.path);
    assert.ok(existsSync(first.path));
    finish();
    assert.ok(!existsSync(first.path) && !existsSync(next.path));
    await assert.rejects(observe(), { code: 'aborted' });
    await second.observe();
});

it('binds normalized coordinates to the frame and maps successive crops to desktop bounds', async t => {
    const { observe, act, calls } = fixture(t);
    const coordinate_space = 'normalized';
    const first = await observe({ coordinate_space });
    assert.equal(first.coordinate_space, coordinate_space);
    const crop = await observe({ coordinate_space, frame_id: first.frame_id,
        region: { left: 250, top: 200, width: 500, height: 600 } });
    assert.deepEqual(calls[1].region, { x: -600, y: 140, width: 400, height: 360 });
    const detail = await observe({ coordinate_space, frame_id: crop.frame_id,
        region: { left: 500, top: 500, width: 500, height: 500 } });
    assert.deepEqual(calls[2].region, { x: -400, y: 320, width: 200, height: 180 });
    const full = await act(detail.frame_id, { coordinate_space, action: 'double_click', x: 1000, y: 0 });
    assert.deepEqual(calls[3].input, { action: 'double_click', button: 'left', x: -201, y: 320 });
    assert.equal(full.coordinate_space, coordinate_space);
    await act(full.frame_id, { coordinate_space, action: 'move', x: 500, y: 500 });
    assert.deepEqual(calls[4].input, { action: 'move', button: 'left', x: -400, y: 320 });
});

it('maps normalized points and crop edges independently of PNG rounding', () => {
    const bounds = { x: -3840, y: 11, width: 3840, height: 2160 };
    for (const [width, height] of [[3840, 2160], [1280, 720], [853, 480], [1, 1]]) {
        const frame = { bounds, width, height, coordinateSpace: 'normalized' };
        const point = input({ action: 'move', x: 333, y: 667 }, frame);
        assert.deepEqual([point.x, point.y], [-2562, 1451]);
        const { region } = observation({ region: { left: 333, top: 667, width: 1, height: 1 } }, frame);
        assert.deepEqual(region, { x: -2562, y: 1451, width: 5, height: 3 });
    }
});

it('rejects mixed units and invalid normalized points and regions without consuming the frame', async t => {
    const { observe, act, calls } = fixture(t);
    await assert.rejects(observe({ coordinate_space: 'screen' }), { code: 'invalid_arguments' });
    const coordinate_space = 'normalized';
    const { frame_id } = await observe({ coordinate_space });
    const region = { left: 999, top: 999, width: 1, height: 1 };
    await assert.rejects(observe({ frame_id, region }), { code: 'invalid_arguments' });
    await assert.rejects(act(frame_id, { action: 'click', x: 1, y: 2 }), { code: 'invalid_arguments' });
    for (const patch of [{ left: 1000 }, { top: -1 }, { width: 2 }, { height: 0 }, { top: 0.5 }]) {
        await assert.rejects(observe({ coordinate_space, frame_id, region: { ...region, ...patch } }),
            { code: 'invalid_arguments' });
    }
    for (const [x, y] of [[-1, 0], [0, 1001], [1.2, 1], ['1', 0]]) {
        await assert.rejects(act(frame_id, { coordinate_space, action: 'click', x, y }), { code: 'invalid_arguments' });
    }
    const detail = await observe({ coordinate_space, frame_id, region });
    assert.deepEqual(calls[1].region, { x: -1, y: 619, width: 1, height: 1 });
    assert.deepEqual([detail.width, detail.height], [1, 1]);
    assert.equal(calls.length, 2);
});

it('intersects individual desktop grants with the host limits before accessing the desktop', async t => {
    const { client, calls } = fixture(t, { authorization: 'session', allowedSessions: [],
        permissions: { keyboard: false, mouse: true } });
    const grant = { observe: true, mouse: true, keyboard: true };
    await assert.rejects(client('other').observe(), { code: 'permission_denied' });
    await assert.rejects(client('child', 'headless', grant).observe(), { code: 'permission_denied' });
    const viewer = client('one', 'ordinary', { ...grant, mouse: false });
    const frame = await viewer.observe();
    await assert.rejects(viewer.act(frame.frame_id, { action: 'move', x: 2, y: 1 }), { code: 'permission_denied' });
    viewer.finish();
    const operator = client('two', 'ordinary', grant);
    const { frame_id } = await operator.observe();
    await assert.rejects(operator.act(frame_id, { action: 'type', text: 'test' }), { code: 'permission_denied' });
    assert.equal(calls.length, 2);
    await operator.act(frame_id, { action: 'move', x: 2, y: 1 });
    assert.equal(calls.length, 3);
});

it('enforces the host policy and validates the entire action before any native input', async t => {
    const { observe, act, client, calls } = fixture(t, { permissions: { keyboard: false, mouse: false } });
    await assert.rejects(client('other').observe(), { code: 'permission_denied' });
    await assert.rejects(client('one', 'headless').observe(), { code: 'permission_denied' });
    const { frame_id } = await observe();
    for (const action of [{ action: 'type', text: 'test' }, { action: 'key', key: 'a', modifiers: ['control'] },
        { action: 'scroll', dy: 1 }, { action: 'double_click', x: 1, y: 0 }]) {
        await assert.rejects(act(frame_id, action), { code: 'permission_denied' });
    }
    for (const action of [{ action: 'type', text: '\0' }, { action: 'key', key: 'enter', modifiers: ['x'] },
        { action: 'scroll', dy: 21 }, { action: 'click', x: 400, y: 0 }, { action: 'click', x: 1.5, y: 5 },
        { action: 'move', x: 0, y: 2, path: '/tmp/b' }, { action: 'type', text: 'a', key: 'enter' }]) {
        await assert.rejects(act(frame_id, action), { code: 'invalid_arguments' });
    }
    await assert.rejects(act(frame_id, { action: 'type', text: '🙃' }), { code: 'unsupported_text' });
    await assert.rejects(act(frame_id, { action: 'script' }), { code: 'unsupported_action' });
    assert.equal(calls.length, 1);
});

it('fences overlapping and cancelled calls across asynchronous helper admission', async t => {
    let inputs = 0;
    const wait = Promise.withResolvers();
    const { observe, act, finish } = fixture(t, {}, async (job, signal, validate) => {
        if (job.input) {
            await wait.promise;
            validate();
            inputs++;
        }
        return { width: 1, height: 1, bounds: desktop, layout: 'primary', sampledAt: Date.now(), png: Buffer.of(1) };
    });
    const first = await observe();
    const pending = act(first.frame_id, { action: 'key', key: 'enter' });
    await assert.rejects(observe(), { code: 'desktop_busy' });
    finish();
    wait.resolve();
    await assert.rejects(pending, { code: 'aborted' });
    assert.equal(inputs, 0);
    assert.equal(existsSync(first.path), false);
});

it('reports dispatched input separately if the following capture fails and never replays it', async t => {
    let sent = 0;
    const { observe, act } = fixture(t, {}, async (job, signal, validate, dispatched) => {
        if (job.input) {
            validate();
            sent++;
            dispatched();
            throw Error('capture failed');
        }
        return { width: 1, height: 1, bounds: desktop, layout: 'primary', sampledAt: Date.now(), png: Buffer.of(1) };
    });
    const first = await observe();
    const key = { action: 'key', key: 'a', modifiers: ['control'] };
    const result = await act(first.frame_id, key);
    assert.equal(result.input_dispatched, true);
    assert.equal(result.screenshot_available, false);
    await assert.rejects(act(first.frame_id, key), { code: 'stale_frame' });
    assert.equal(sent, 1);
});

it('expires input before image comparison and enforces frame count, bytes and TTL', async t => {
    t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 1 });
    const { observe, act } = fixture(t, { frameTtlSeconds: 1,
        screenshots: { maxFrames: 2, maxBytes: 8, ttlSeconds: 4 } });
    const one = await observe();
    const two = await observe();
    t.mock.timers.tick(1100);
    await assert.rejects(act(two.frame_id, { action: 'key', key: 'enter' }), { code: 'stale_frame' });
    assert.ok(existsSync(two.path));
    const three = await observe();
    assert.equal(existsSync(one.path), false);
    assert.ok(existsSync(two.path) && existsSync(three.path));
    t.mock.timers.tick(5000);
    assert.equal(existsSync(three.path), false);
    await assert.rejects(fixture(t, { screenshots: { maxBytes: 3 } }).observe(), { code: 'capture_too_large' });
});

it('keeps target paths out of host I/O and requires an explicit mapping for Docker and SSH', async t => {
    const { config, observe } = fixture(t);
    const store = new ConfigurationStore(config);
    const docker = parseConfigText(store.read('launch', 'docker').text, 'docker.jsonc');
    const select = (id, doc) => {
        store.save('launch', id, JSON.stringify(doc), null);
        snapshotConfigs(store, id, { launchConfig: id, workerConfig: 'default' });
    };
    select('unmapped', docker);
    assert.throws(() => workerDirectory(config, 'unmapped'), { code: 'screenshot_directory_unavailable' });
    const ssh = structuredClone(docker);
    ssh.management.target = { kind: 'ssh', host: 'example.invalid', args: [], command: 'ssh' };
    select('remote', ssh);
    assert.throws(() => workerDirectory(config, 'remote'), { code: 'screenshot_directory_unavailable' });
    select('mapped-ssh', { ...ssh, computerUse: { screenshotDirectory: '/shared/desktop' } });
    const mapping = workerDirectory(config, 'mapped-ssh');
    assert.equal(mapping.paths.join(mapping.root, 'file.png'), '/shared/desktop/file.png');
    for (const path of ['../target', 'C:\\target', '/target\ninjection']) {
        assert.throws(() => launchDocument(JSON.stringify({ ...docker,
            computerUse: { screenshotDirectory: path } }), config), /absolute worker path/);
    }
    select('one', { ...docker, computerUse: { screenshotDirectory: '/shared/desktop' } });
    const result = await observe();
    assert.match(result.path, /^\/shared\/desktop\/session-[0-9a-f]+\/run-[\da-f-]+\/frame-[\da-f-]+\.png$/);
    assert.ok(existsSync(join(screenshotRoot(config), result.path.slice('/shared/desktop/'.length))));
});

it('cleans only its own generated files on restart, rejects links and validates settings', async t => {
    const { config, observe } = fixture(t);
    const first = await observe();
    const keep = join(dirname(first.path), 'unrelated.png');
    writeFileSync(keep, 'do not delete');
    clearOrphans(screenshotRoot(config), new ScreenshotCleanup());
    assert.deepEqual(readdirSync(dirname(first.path)), ['unrelated.png']);
    const link = join(config.dataDir, 'linked');
    symlinkSync(dirname(first.path), link, 'junction');
    assert.throws(() => clearOrphans(link, new ScreenshotCleanup()), /unsafe/);
    for (const patch of [{ enabled: 'yes' }, { allowedSessions: ['../other'] },
        { permissions: { keyboard: 1 } }, { screenshots: { ttlSeconds: -1 } }]) {
        const invalid = structuredClone(config);
        Object.assign(invalid.computerUse, patch);
        assert.throws(() => validateConfig(invalid), /computerUse/);
    }
    for (const maxEdge of [0, -1, 1.5, '1280']) {
        assert.throws(() => loadConfig({ overrides: { computerUse: { screenshots: { maxEdge } } } }), /maxEdge/);
    }
});

it('handles missing optional native modules without loading them into the Hub', async t => {
    const { config } = fixture(t);
    mkdirSync(join(config.dataDir, 'computer-use'));
    const job = { maxEdge: config.computerUse.screenshots.maxEdge };
    await assert.rejects(robotDesktop(config.dataDir)(job, new AbortController().signal, () => {}, () => {}),
        error => ['backend_unavailable', 'unsupported_environment'].includes(error.code));
});

it('starts the input deadline at sampling and rechecks it before granting input', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: 100 });
    let slowCapture = true;
    const { observe, act } = fixture(t, { frameTtlSeconds: 1 }, async (job, signal, validate) => {
        const sampledAt = Date.now();
        if (slowCapture || job.input) t.mock.timers.tick(2500);
        if (job.input) {
            validate();
            assert.fail('stale input was admitted');
        }
        return { sampledAt, bounds: desktop, width: 800, height: 600, layout: 'home', png: Buffer.of(1) };
    });
    const old = await observe();
    assert.ok(old.frame_expired);
    assert.ok(existsSync(old.path));
    await assert.rejects(act(old.frame_id, { action: 'move', x: 0, y: 0 }), { code: 'stale_frame' });
    slowCapture = false;
    const fresh = await observe();
    assert.equal(fresh.frame_expired, false);
    await assert.rejects(act(fresh.frame_id, { action: 'key', key: 'enter' }), { code: 'stale_frame' });
});

for (const retry of ['timer', 'shutdown']) it('retains failed unlinks against quota and retries at ' + retry, async t => {
    t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 1 });
    const { observe, finish, service, client } = fixture(t, { screenshots: { maxBytes: 8, ttlSeconds: 2 } });
    const first = await observe();
    const second = await observe();
    const real = fs.unlinkSync;
    let busy = true;
    const unlink = t.mock.method(fs, 'unlinkSync', path => {
        if (busy && path === first.path) throw Object.assign(Error('busy'), { code: 'EBUSY' });
        return real(path);
    });
    syncBuiltinESMExports();
    t.after(() => { unlink.mock.restore(); syncBuiltinESMExports(); });
    finish();
    assert.ok(existsSync(first.path));
    assert.equal(existsSync(second.path), false);
    // Another run can take the desktop, but four bytes remain charged.
    const other = client('two');
    const third = await other.observe();
    await other.observe();
    assert.equal(existsSync(third.path), false);
    busy = false;
    if (retry === 'timer') t.mock.timers.tick(1000);
    else await service.close();
    assert.equal(existsSync(first.path), false);
});

it('uses qualified Windows paths for both local screenshot roots, including forward-slash UNC',
    { skip: process.platform !== 'win32' }, async t => {
        const { config, observe } = fixture(t);
        const store = new ConfigurationStore(config);
        const local = parseConfigText(store.read('launch', 'local').text, 'local.jsonc');
        const drive = launchDocument(JSON.stringify({ ...local,
            computerUse: { screenshotDirectory: 'D:/screens' } }), config);
        assert.equal(drive.computerUse.screenshotDirectory, 'D:/screens');
        for (const path of ['/screens', '\\screens', 'D:screens']) {
            assert.throws(() => launchDocument(JSON.stringify({ ...local,
                computerUse: { screenshotDirectory: path } }), config), /absolute worker path/);
            assert.throws(() => loadConfig({ overrides: { computerUse: { screenshots: { directory: path } } } }),
                /qualified drive or UNC/);
        }
        store.save('launch', 'unc', JSON.stringify({ ...local,
            computerUse: { screenshotDirectory: '//server/share/screens' } }), null);
        snapshotConfigs(store, 'one', { launchConfig: 'unc', workerConfig: 'default' });
        const first = await observe();
        assert.ok(first.path.startsWith('\\\\server\\share\\screens\\session-'));
    });

it('requires a known X11 primary output and invalidates same-size layout changes', () => {
    const root = { x: 0, y: 0, width: 1600, height: 600 };
    const pair = primary => report(1600, 600, [
        output('DP-1', '800x600+0+0', primary === 1),
        output('DP-2', '800x600+800+0', primary === 2),
    ]);
    const right = x11Layout(pair(2), root);
    assert.deepEqual(right.bounds, { x: 800, y: 0, width: 800, height: 600 });
    assert.notEqual(right.id, x11Layout(pair(1), root).id);
    assert.throws(() => x11Layout(pair(0), root));
    assert.throws(() => x11Layout(pair(2).replace('1.000000', '0.800000'), root));
    assert.throws(() => x11Layout(pair(2), { ...root, width: 800 }));
    assert.throws(() => x11Layout('', root));
});

function nativeFixture(t, width, height, methods = '') {
    let helper;
    const ctx = fixture(t, {}, (...args) => helper(...args));
    const root = ctx.config.dataDir;
    const files = installNativeFixture(t, root, width, height, methods);
    helper = robotDesktop(root);
    return { ...ctx, ...files };
}

function installNativeFixture(t, root, width, height, methods) {
    const { install, layout } = fakeDesktop(t, root, width, height);
    const events = join(root, 'input-events');
    const release = join(root, 'release');
    const captures = join(root, 'captures');
    install('robotjs', [
        'const fs = require("node:fs");',
        'const log = value => fs.appendFileSync(' + JSON.stringify(events) + ', value);',
        'const release = ' + JSON.stringify(release) + ';',
        'const layout = ' + JSON.stringify(layout) + ';',
        'module.exports = { setXDisplayName() {}, getAccessibilityPermission: () => true,',
        'getScreenCapturePermission: () => true, getDisplays: () => [' +
            JSON.stringify({ x: 0, y: 0, width, height, isMain: true }) + '],',
        'screen: { capture(x,y,w,h) {',
        'fs.appendFileSync(' + JSON.stringify(captures) + ', [x,y,w,h].join(",")+";");',
        'const image=Buffer.alloc(4*w*h);',
        'for(let j=0;j<h;j++) for(let i=0;i<w;i++) {',
        'image[(j*w+i)*4+2]=x+i; image[(j*w+i)*4+1]=y+j; }',
        'return {width:w,height:h,byteWidth:w*4,bytesPerPixel:4,image}; } },',
        'moveMouse: (x,y) => log(x+","+y),',
        methods,
        '};',
    ].join('\n'));
    // Force a second encoding pass, then return the sampled pixels verbatim.
    install('pngjs', 'exports.PNG = {sync:{write:({width,data})=>width>5?Buffer.alloc(8388609):data}};');
    return { events, release, layout, captures, install };
}

it('rejects malformed waits, key holds and window options before consuming a frame', async t => {
    const { observe, act, calls } = fixture(t);
    const { frame_id } = await observe();
    const key = { action: 'key', key: 'space' };
    for (const args of [
        { hold_ms: 501 }, { hold_ms: 0 }, { hold_ms: 1.2 }, { wait_ms: -1 }, { wait_ms: 5001 },
        { wait_for: null }, { wait_for: [] }, { wait_for: { stable_ms: 1001 } },
        { wait_for: { timeout_ms: 5001 } }, { wait_for: { timeout_ms: 300, stable_ms: 200 } },
        { wait_for: { region: { left: 1, top: 1, width: 400, height: 3 } } },
        { wait_for: { auto_retry: true } }, { action: 'type', key: undefined, text: 'a', hold_ms: 30 },
        { bind_window: false },
    ]) await assert.rejects(act(frame_id, { ...key, ...args }), { code: 'invalid_arguments' });
    for (const args of [{ bind_window: 'test' }, { bind_window: true, frame_id }]) {
        await assert.rejects(observe(args), { code: 'invalid_arguments' });
    }
    await assert.rejects(act(frame_id, { action: 'move', x: 1, y: 2, hold_ms: 10 }), { code: 'invalid_arguments' });
    const result = await act(frame_id, key);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].waitMs, 150);
    assert.equal(calls[1].input.holdMs, undefined);
    assert.equal(result.wait_status, undefined);
});

it('holds a key once and polls a region locally before publishing only the settled full view', async t => {
    const { observe, act, events, install } = nativeFixture(t, 4, 4, [
        'setKeyboardDelay(ms) { log("hold=" + ms + ";"); },',
        'keyTap(key) { log("tap=" + key + ";"); this.screen.pressed = true; },',
        'screen: { n: 0, capture(x,y,w,h) {',
        'log([x,y,w,h].join(",")+";");',
        'const color = this.pressed ? (++this.n < 2 ? 0 : this.n < 3 ? 60 : 120) : 0;',
        'return {width:w,height:h,byteWidth:w*4,bytesPerPixel:4,image:Buffer.alloc(4*w*h,color)}; } },',
    ].join('\n'));
    install('pngjs', 'exports.PNG={sync:{write:({data})=>{require("node:fs").appendFileSync('
        + JSON.stringify(events) + ',"encode;");return data}}};');
    const coordinate_space = 'normalized';
    const first = await observe({ coordinate_space });
    const after = await act(first.frame_id, { coordinate_space, action: 'key', key: 'space', hold_ms: 45,
        wait_ms: 0, wait_for: { region: { left: 500, top: 250, width: 500, height: 500 }, stable_ms: 80 } });
    assert.equal(after.wait_status, 'stable');
    assert.equal(after.input_dispatched, true);
    assert.equal(readFileSync(after.path)[0], 120);
    assert.match(readFileSync(events, 'utf8'),
        /^0,0,4,4;encode;hold=45;2,1,2,2;tap=space;(?:2,1,2,2;){4,}0,0,4,4;encode;$/);
});

it('returns the final image on no change or continuous animation without a second input', async t => {
    const { observe, act, events } = nativeFixture(t, 2, 2, [
        'keyTap(k) { log(k); this.screen.animate = k === "b"; },',
        'screen: { n: 0, capture() { return {width:2,height:2,byteWidth:8,bytesPerPixel:4,',
        'image:Buffer.alloc(16, this.animate ? (++this.n%2 ? 255 : 0) : 0)}; } },',
    ].join('\n'));
    let frame = await observe();
    for (const [key, status] of [['a', 'unchanged'], ['b', 'timeout']]) {
        frame = await act(frame.frame_id, { action: 'key', key, wait_ms: 0,
            wait_for: { timeout_ms: 310, stable_ms: 200 } });
        assert.equal(frame.wait_status, status);
        assert.ok(existsSync(frame.path));
        assert.equal(frame.input_dispatched, true);
    }
    assert.equal(readFileSync(events, 'utf8'), 'ab');
});

it('does not confirm stability when sampling crosses the deadline', async t => {
    // The change at 175 ms needs until 375 ms to settle, beyond the 300 ms budget.
    const { observe, act, events } = nativeFixture(t, 2, 2, [
        'keyTap() { log("key;"); this.screen.times = [175,285,393,410];',
        'let now=0; Object.defineProperty(performance,"now",{value:()=>now});',
        'this.screen.advance = ms => { now=ms; log(ms+";"); }; },',
        'screen: { capture() { if(this.times) this.advance(this.times.shift());',
        'return {width:2,height:2,byteWidth:8,bytesPerPixel:4,image:Buffer.alloc(16,this.times ? 255 : 0)}; } },',
    ].join('\n'));
    const first = await observe();
    const result = await act(first.frame_id, { action: 'key', key: 'a', wait_ms: 80,
        wait_for: { timeout_ms: 300, stable_ms: 200 } });
    assert.equal(result.wait_status, 'timeout');
    assert.equal(result.input_dispatched, true);
    assert.equal(readFileSync(result.path)[0], 255);
    assert.equal(readFileSync(events, 'utf8'), 'key;175;285;393;410;');
});

it('requires a fresh grant and a matching window, cursor, layout and frame for the second Windows click',
    { skip: process.platform !== 'win32' }, async t => {
        const { observe, act, config, install, events, release } = nativeFixture(t, 4, 4, [
            'getScreenCapturePermission() {',
            '  process.on("message", msg => { if (msg === "input") log("grant;"); }); return true; },',
            'getDisplays() { return [{x:0,y:0,width:globalThis.change==="layout" ? 3 : 4,height:4,isMain:true}]; },',
            'moveMouse() { log("move;"); },',
            'mouseClick(button, double) { log(double ? "pair;" : "click;");',
            '  globalThis.change=fs.readFileSync(release,"utf8");',
            '  if (globalThis.change==="expiry") Date.now=()=>Number.MAX_SAFE_INTEGER; }',
        ].join('\n'));
        install('koffi', [
            'exports.struct = () => {};',
            'exports.load = () => ({ func: sig => ({',
            'GetForegroundWindow: () => globalThis.change==="focus" ? 2 : 1,',
            'GetWindowThreadProcessId: (handle,pid) => {pid[0]=99;return 10;},',
            'WindowFromPoint: () => globalThis.change==="hit" ? 2 : 1, GetAncestor: h => h,',
            'GetCursorPos: p => {p.x=globalThis.change==="cursor" ? 2 : 1; p.y=0; return 1;}',
            '})[sig.split(" ")[2].split("(")[0]] });',
        ].join('\n'));
        const action = { action: 'double_click', x: 1, y: 0, wait_ms: 0 };
        for (const change of ['focus', 'cursor', 'hit', 'layout', 'expiry', 'none']) {
            writeFileSync(release, change);
            writeFileSync(events, '');
            const { frame_id } = await observe({ bind_window: true });
            const result = await act(frame_id, action);
            const prefix = 'grant;move;grant;click;grant;';
            assert.equal(readFileSync(events, 'utf8'), prefix + (change === 'none' ? 'click;' : ''), change);
            if (change === 'none') {
                assert.ok(result.frame_id && result.input_dispatched);
                continue;
            }
            assert.equal(result.reason, ['layout', 'expiry'].includes(change) ? 'stale_frame' : 'focus_lost');
            assert.equal(result.partial_delivery, true);
            assert.equal(result.clicks_dispatched, 1);
            assert.equal(result.screenshot_available, false);
            await assert.rejects(act(frame_id, action), { code: 'stale_frame' });
        }
        // The Hub can also reject the second grant before the helper rechecks the frame.
        writeFileSync(events, '');
        let admissions = 0;
        await assert.rejects(robotDesktop(config.dataDir)({
            maxEdge: 4, window: '1/99/10', expires: Date.now() + 5000, input: { ...action, button: 'left' },
        }, new AbortController().signal, () => {
            if (++admissions === 4) throw new ToolFailure('stale_frame', 'expired at grant');
        }, () => assert.fail('double-click unexpectedly completed')), { code: 'stale_frame', clicks: 1 });
        assert.equal(readFileSync(events, 'utf8'), 'grant;move;grant;click;');
    });

it('fails closed if the optional window guard is unavailable', async t => {
    const { observe, captures } = nativeFixture(t, 3, 3);
    await assert.rejects(observe({ bind_window: true }), { code: 'window_binding_unavailable' });
    assert.equal(existsSync(captures), false);
    assert.ok((await observe()).frame_id);
});

it('keeps the bound window across frames and failed calls and rechecks focus before every grant',
    { skip: process.platform !== 'win32' }, async t => {
        const { observe, act, install, events, release } = nativeFixture(t, 4, 4,
            'keyTap(k) { log(k); if (k === "b") fs.writeFileSync(release, "2"); },'
            + 'typeString(k) { log(k); fs.writeFileSync(release, "2"); }');
        install('koffi', [
            'const fs = require("node:fs"); const state = ' + JSON.stringify(release) + ';',
            'exports.struct = () => {};',
            'exports.load = () => ({ func: sig => ({',
            'GetForegroundWindow: () => Number(fs.readFileSync(state)),',
            'GetWindowThreadProcessId: (handle,pid) => { pid[0] = 99; return 10; },',
            'WindowFromPoint: p => p.x === 1 ? 1 : 3, GetAncestor: h => h,',
            'GetCursorPos: p => {p.x=2;p.y=0;return 1;}',
            '})[sig.split(" ")[2].split("(")[0]] });',
        ].join('\n'));
        writeFileSync(release, '1');
        const first = await observe({ bind_window: true });
        assert.equal(first.window_bound, true);
        const second = await act(first.frame_id, { action: 'key', key: 'a', wait_ms: 0 });
        assert.equal(second.window_bound, true);
        writeFileSync(release, '2');
        await assert.rejects(act(second.frame_id, { action: 'key', key: 'x' }), { code: 'focus_lost' });
        await assert.rejects(observe(), { code: 'focus_lost' });
        await assert.rejects(observe({ bind_window: true }), { code: 'focus_lost' });
        writeFileSync(release, '1');
        await assert.rejects(act((await observe()).frame_id, { action: 'click', x: 3, y: 0 }), { code: 'focus_lost' });
        const moved = await act((await observe()).frame_id, { action: 'click', x: 1, y: 0 });
        assert.equal(moved.pointer_move_dispatched, true);
        assert.equal(moved.click_dispatched, false);
        assert.equal(moved.clicks_dispatched, 0);
        assert.equal(moved.reason, 'focus_lost');
        const lost = await act((await observe()).frame_id, { action: 'key', key: 'b', wait_ms: 0, wait_for: {} });
        assert.equal(lost.input_dispatched, true);
        assert.equal(lost.reason, 'focus_lost');
        assert.equal(lost.screenshot_available, false);
        writeFileSync(release, '1');
        await assert.rejects(act((await observe()).frame_id, { action: 'type', text: 'cd' }), { code: 'delivery_unknown' });
        assert.equal(readFileSync(events, 'utf8'), 'a1,0bc');
        assert.equal((await observe({ bind_window: false })).window_bound, undefined);
        assert.ok((await observe()).frame_id);
    });

it('returns a single sample with native detail and maps clicks from a selected crop', async t => {
    const { act, observe, captures, events } = nativeFixture(t, 8, 6, 'mouseClick() {log(":click");}');
    const coordinate_space = 'normalized';
    const first = await observe({ coordinate_space });
    const regions = [{ left: 0, top: 0, width: 500, height: 500 },
        { left: 500, top: 500, width: 500, height: 500 }];
    const multi = await observe({ coordinate_space, frame_id: first.frame_id, regions });
    assert.equal(readFileSync(captures, 'utf8'), '0,0,8,6;0,0,8,6;');
    assert.deepEqual([multi.width, multi.height], [4, 3]);
    assert.deepEqual([multi.view_1_width, multi.view_2_height], [4, 3]);
    assert.deepEqual([...readFileSync(multi.view_1_path).subarray(-4)], [3, 2, 0, 255]);
    assert.deepEqual([...readFileSync(multi.view_2_path).subarray(0, 4)], [4, 3, 0, 255]);
    const click = { action: 'click', coordinate_space, view_id: 2, x: 1000, y: 1000 };
    await assert.rejects(act(first.frame_id, click), { code: 'stale_frame' });
    await assert.rejects(act(multi.frame_id, { ...click, view_id: 3 }), { code: 'invalid_arguments' });
    const after = await act(multi.frame_id, click);
    assert.equal(readFileSync(events, 'utf8'), '7,5:click');
    assert.equal(after.view_1_path, undefined);
    await assert.rejects(act(multi.frame_id, { ...click, view_id: 1 }), { code: 'stale_frame' });
    await assert.rejects(act(after.frame_id, click), { code: 'invalid_arguments' });
});

it('maps nested region views including padded HiDPI BGR data and legacy PNG pixels', async t => {
    const { observe, act, events } = nativeFixture(t, 5, 4, [
        'screen: { capture(x,y,w,h) { const width=2*w,height=2*h,byteWidth=width*3+3;',
        'const image=Buffer.alloc(height*byteWidth);',
        'for(let j=0;j<height;j++) for(let i=0;i<width;i++){',
        'image[j*byteWidth+i*3]=2*x+i;image[j*byteWidth+i*3+1]=2*y+j;}',
        'return {image,width,height,byteWidth,bytesPerPixel:3}; } },',
    ].join('\n'));
    const first = await observe();
    const region = { left: 3, top: 2, width: 2, height: 2 };
    const multi = await observe({ frame_id: first.frame_id, regions: [region] });
    assert.deepEqual([multi.view_1_width, multi.view_1_height], [4, 4]);
    const bytes = readFileSync(multi.view_1_path);
    assert.deepEqual([...bytes.subarray(0, 4)], [0, 4, 6, 255]);
    assert.deepEqual([...bytes.subarray(-4)], [0, 7, 9, 255]);
    const next = await observe({ frame_id: multi.frame_id, view_id: 1,
        region: { left: 2, top: 2, width: 2, height: 2 } });
    assert.deepEqual([next.width, next.height], [2, 2]);
    await act(next.frame_id, { action: 'move', x: 1, y: 1 });
    assert.equal(readFileSync(events, 'utf8'), '4,3');
});

it('checks every view and reserves all cache slots before publishing multi-region results', async t => {
    const { observe, config, captures } = nativeFixture(t, 4, 4);
    const { frame_id } = await observe();
    const region = { left: 0, top: 0, width: 2, height: 2 };
    for (const args of [
        { regions: [] }, { regions: [region, null] }, { regions: [region], region },
        { regions: Array(5).fill(region) }, { regions: [region, { ...region, width: 5 }] },
        { regions: [region], view_id: 1 }, { regions: [region], bind_window: false },
    ]) await assert.rejects(observe({ frame_id, ...args }), { code: 'invalid_arguments' });
    assert.equal(readFileSync(captures, 'utf8'), '0,0,4,4;');
    config.computerUse.screenshots.maxFrames = 2;
    await assert.rejects(observe({ frame_id, regions: [region, region] }), { code: 'capture_too_large' });
    const again = await observe();
    config.computerUse.screenshots.maxBytes = 79;
    await assert.rejects(observe({ frame_id: again.frame_id, regions: [region] }), { code: 'capture_too_large' });
    config.computerUse.screenshots.maxBytes = 80;
    const last = await observe();
    const both = await observe({ frame_id: last.frame_id, regions: [region] });
    assert.equal(existsSync(last.path), false);
    assert.ok(existsSync(both.path) && existsSync(both.view_1_path));
});

it('limits the first encode of 4K frames and recaptures a small region at native detail', async t => {
    const { observe, act, events, captures, install } = nativeFixture(t, 3840, 2160, 'mouseClick() { log(":click"); }');
    install('pngjs', 'exports.PNG = {sync:{write:({width,height})=>{'
        + 'if (Math.max(width,height)>1280) throw Error("encoded oversized frame");'
        + 'return Buffer.from(width+"x"+height); }}};');
    const coordinate_space = 'normalized';
    const first = await observe({ coordinate_space });
    assert.deepEqual([first.width, first.height], [1280, 720]);
    assert.equal(readFileSync(first.path, 'utf8'), '1280x720');
    const crop = await observe({ coordinate_space, frame_id: first.frame_id,
        region: { left: 750, top: 500, width: 250, height: 500 } });
    assert.deepEqual([crop.width, crop.height], [960, 1080]);
    const after = await act(crop.frame_id, { coordinate_space, action: 'click', x: 1000, y: 1000 });
    assert.equal(readFileSync(events, 'utf8'), '3839,2159:click');
    assert.equal(readFileSync(captures, 'utf8'), '0,0,3840,2160;2880,1080,960,1080;0,0,3840,2160;');
    assert.deepEqual([after.width, after.height], [1280, 720]);
});

it('keeps thin lines at fractional right and bottom edges of legacy pixel crops', async t => {
    const { observe, act, config, events } = nativeFixture(t, 10, 10, [
        'screen: { capture(x,y,w,h) { const image = Buffer.alloc(4*w*h);',
        'for (let j=0;j<h;j++) for (let i=0;i<w;i++) {',
        '    if (x+i===2) image[(j*w+i)*4+2]=255;',
        '    if (y+j===2) image[(j*w+i)*4+1]=255;',
        '} return {width:w,height:h,byteWidth:4*w,bytesPerPixel:4,image}; } },',
    ].join('\n'));
    config.computerUse.screenshots.maxEdge = 4;
    const preview = await observe();
    // The first PNG cell covers [0, 2.5) on each axis. Both lines contribute 20%.
    assert.deepEqual([...readFileSync(preview.path).subarray(0, 4)], [51, 51, 0, 255]);
    const next = await act(preview.frame_id, { action: 'move', x: 0, y: 0 });
    assert.equal(readFileSync(events, 'utf8'), '1,1');
    const crop = await observe({ frame_id: next.frame_id, region: { left: 0, top: 0, width: 1, height: 1 } });
    assert.deepEqual([crop.width, crop.height], [3, 3]);
    assert.deepEqual([...readFileSync(crop.path).subarray(-4)], [255, 255, 0, 255]);
});

it('fits a portrait bitmap to a custom edge and keeps thin lines in the scaled image', async t => {
    const { observe, act, config, events } = nativeFixture(t, 5, 8, [
        // HiDPI BGR with two bytes of row padding. One blue column per three source pixels.
        'screen: { capture() { const image = Buffer.alloc(32*16);',
        'for (let y=0;y<16;y++) for (let x=0;x<10;x+=3) image[y*32+x*3]=255;',
        'return {width:10,height:16,byteWidth:32,bytesPerPixel:3,image}; } },',
    ].join('\n'));
    config.computerUse.screenshots.maxEdge = 5;
    const frame = await observe({ coordinate_space: 'normalized' });
    assert.deepEqual([frame.width, frame.height], [3, 5]);
    const pixels = readFileSync(frame.path);
    for (let row = 0; row < frame.height; ++row) {
        const offset = (row * frame.width + 1) * 4;
        assert.deepEqual([...pixels.subarray(offset, offset + 4)], [0, 0, 102, 255]);
    }
    await act(frame.frame_id, { coordinate_space: 'normalized', action: 'move', x: 500, y: 500 });
    assert.equal(readFileSync(events, 'utf8'), '2,4');
});

it('sets DPI awareness only for Windows desktop helpers', async t => {
    const previous = process.env.__COMPAT_LAYER;
    t.after(() => {
        if (previous === undefined) delete process.env.__COMPAT_LAYER;
        else process.env.__COMPAT_LAYER = previous;
    });
    delete process.env.__COMPAT_LAYER;
    // Each observation and input starts a fresh helper. Record the environment
    // inside its RobotJS fixture, before the first display query.
    const { observe, act, events } = nativeFixture(t, 4, 4, [
        'getScreenCapturePermission() {',
        '    log((process.env.__COMPAT_LAYER ?? "").toUpperCase() + "\\n");',
        '    return true;',
        '},',
    ].join('\n'));
    const frame = await observe();
    const win = process.platform === 'win32';
    assert.equal(readFileSync(events, 'utf8'), win ? 'HIGHDPIAWARE\n' : '\n');
    assert.equal(process.env.__COMPAT_LAYER, undefined);

    const inherited = 'DisableDXMaximizedWindowedMode DPIUnaware';
    process.env.__COMPAT_LAYER = inherited;
    const result = await act(frame.frame_id, { action: 'move', x: 3, y: 3 });
    assert.equal(result.input_dispatched, true);
    const expected = win ? 'DISABLEDXMAXIMIZEDWINDOWEDMODE HIGHDPIAWARE' : inherited.toUpperCase();
    assert.deepEqual(readFileSync(events, 'utf8').split('\n').slice(1), [expected, '3,3']);
    assert.equal(process.env.__COMPAT_LAYER, inherited);
});

for (const cancel of ['run', 'disconnect', 'deadline']) it('lets a started key finish on ' + cancel, async t => {
    const { observe, act, finish, client, events, release } = nativeFixture(t, 4, 4, [
        'typeString(text) { log("down:"+text);',
        'const end = Date.now()+8000;',
        'while (!fs.existsSync(release) && Date.now()<end) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,5);',
        'log(":up"); }',
    ].join('\n'));
    const frame = await observe();
    const peer = new AbortController();
    let timeout;
    if (cancel === 'deadline') {
        const timer = globalThis.setTimeout;
        t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
            if (ms === 15000) timeout = fn;
            return timer(fn, ms, ...args);
        });
    }
    const pending = act(frame.frame_id, { action: 'type', text: 'ab' }, peer.signal);
    const outcome = assert.rejects(pending, { code: 'delivery_unknown' });
    try {
        await until(() => existsSync(events) && readFileSync(events, 'utf8') === 'down:a', { timeout: 5000 });
        if (cancel === 'run') finish();
        else if (cancel === 'disconnect') peer.abort();
        else timeout();
        await assert.rejects(client('two').observe(), { code: 'desktop_busy' });
    } finally {
        writeFileSync(release, '');
    }
    await outcome;
    assert.equal(readFileSync(events, 'utf8'), 'down:a:up');
    await client('two').observe();
});

it('finishes a mouse release before shutting down the desktop helper', async t => {
    const { observe, act, service, events, release } = nativeFixture(t, 4, 4, [
        'mouseClick() { log(":pressed");',
        'const end = Date.now()+8000;',
        'while (!fs.existsSync(release) && Date.now()<end) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,5);',
        'log(":released"); }',
    ].join('\n'));
    const frame = await observe();
    const pending = act(frame.frame_id, { action: 'click', x: 2, y: 3 });
    await until(() => existsSync(events) && readFileSync(events, 'utf8') === '2,3:pressed', { timeout: 5000 });
    const closing = service.close();
    writeFileSync(release, '');
    const [result] = await Promise.all([pending, closing]);
    assert.equal(result.input_dispatched, true);
    assert.equal(result.screenshot_available, false);
    assert.equal(readFileSync(events, 'utf8'), '2,3:pressed:released');
});

it('only captures the primary X11 output and refuses a click when the primary switches',
    { skip: process.platform !== 'linux' }, async t => {
        const { layout, observe, act, captures, events } = nativeFixture(t, 8, 4);
        const show = primary => writeFileSync(layout, report(8, 4, [
            output('A', '4x4+0+0', primary === 'A'), output('B', '4x4+4+0', primary === 'B'),
        ]));
        show('B');
        const first = await observe();
        assert.equal(readFileSync(captures, 'utf8'), '4,0,4,4;');
        show('A');
        await assert.rejects(act(first.frame_id, { action: 'click', x: 1, y: 1 }), { code: 'stale_frame' });
        show('');
        await assert.rejects(observe(), { code: 'desktop_unavailable' });
        assert.equal(readFileSync(captures, 'utf8'), '4,0,4,4;');
        assert.equal(existsSync(events), false);
    });

for (const action of ['click', 'double_click']) {
    it('stops ' + action + ' if the primary changes inside moveMouse', async t => {
        const pair = primary => report(8, 4, [
            output('A', '4x4+0+0', primary === 'A'), output('B', '4x4+4+0', primary === 'B'),
        ]);
        const { observe, act, events, layout } = nativeFixture(t, 8, 4, [
            'moveMouse(x,y) { log(x + "," + y); fs.writeFileSync(layout, ' + JSON.stringify(pair('A')) + '); },',
            'mouseClick() { log(":click"); },',
            // On Linux, use the real RandR parser and a constant root framebuffer.
            process.platform === 'linux' ? '' :
                'getDisplays() { const left = fs.readFileSync(layout,"utf8").includes("A connected primary");'
                + 'return [{x:0,y:0,width:4,height:4,isMain:left},{x:4,y:0,width:4,height:4,isMain:!left}]; }',
        ].join('\n'));
        writeFileSync(layout, pair('B'));
        const frame = await observe();
        const result = await act(frame.frame_id, { action, x: 1, y: 1 });
        assert.equal(readFileSync(events, 'utf8'), '5,1');
        assert.equal(result.pointer_move_dispatched, true);
        assert.equal(result.click_dispatched, false);
        assert.equal(result.screenshot_available, false);
        assert.equal(result.reason, 'stale_frame');
        await assert.rejects(act(frame.frame_id, { action, x: 1, y: 1 }), { code: 'stale_frame' });
        assert.notEqual((await observe()).frame_id, frame.frame_id);
    });
}

const stuckKey = 'keyTap() { log("down"); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,8000); log(":up"); }';

it('bounds a stuck key after the deadline and suspends the desktop across runs', async t => {
    const { observe, act, client, events } = nativeFixture(t, 4, 4, stuckKey);
    const frame = await observe();
    const timer = globalThis.setTimeout;
    let deadline;
    t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
        if (ms === 15000) deadline = fn;
        return timer(fn, ms, ...args);
    });
    const pending = act(frame.frame_id, { action: 'key', key: 'a', modifiers: ['control'] });
    const outcome = assert.rejects(pending, { code: 'delivery_unknown' });
    await until(() => existsSync(events), { timeout: 5000 });
    const start = performance.now();
    deadline();
    await outcome;
    assert.ok(performance.now() - start < 5000);
    assert.equal(readFileSync(events, 'utf8'), 'down');
    assert.equal(existsSync(frame.path), false);
    await assert.rejects(client('two').observe(), { code: 'input_release_unknown' });
});

it('shuts down listeners and removes screenshots even when a native key never returns', async t => {
    const { hub, config } = await startTestHub({ computerUse: policy });
    const { events } = installNativeFixture(t, config.dataDir, 4, 4, stuckKey);
    const session = hub.registry.create('one', {});
    const endpoints = hub.supervisor.endpointsFor(session.id, session.token);
    const worker = await connectWorker(endpoints.events);
    let stopping;
    t.after(async () => {
        await worker.close();
        await (stopping ?? hub.stop());
        rmSync(config.dataDir, { recursive: true, force: true });
    });
    worker.send(workerEvent({ session: session.id, runId: 'r1', event: 'input_admitted' }));
    const start = async (op, args) => {
        const url = new URL(endpoints.tools);
        url.pathname += '/declared/computer/' + op;
        const peer = await connectWorker(url.href);
        peer.send({ type: 'tool_request', data: { worker_id: 'worker-1', run_id: 'r1',
            session_id: session.id, request_id: op, arguments: args } });
        return peer;
    };
    const observed = await start('observe', {});
    const { data } = await observed.waitFor(m => m.type === 'tool_response', { timeout: 5000 });
    const fields = Object.fromEntries(data.result.records[0].fields.map(f => [f.name, f.value]));
    const action = await start('act', { frame_id: fields.frame_id, action: 'key', key: 'a' });
    await until(() => existsSync(events), { timeout: 5000 });
    const began = performance.now();
    stopping = hub.stop();
    await stopping;
    assert.ok(performance.now() - began < 5000);
    await action.waitForClose();
    assert.equal(hub.http.server.listening, false);
    assert.equal(hub.toolHttp.server.listening, false);
    assert.equal(existsSync(fields.path), false);
    assert.equal(readFileSync(events, 'utf8'), 'down');
});

for (const width of [8, 9]) it('samples the same pixels it targets across successive crops of width ' + width, async t => {
    const { observe, act, events } = nativeFixture(t, width, 5);
    const first = await observe();
    const pixels = readFileSync(first.path);
    const bounds = { x: 0, y: 0, width, height: 5 };
    for (let y = 0; y < first.height; ++y) {
        for (let x = 0; x < first.width; ++x) {
            const point = input({ action: 'move', x, y }, { ...first, bounds });
            const offset = 4 * (y * first.width + x);
            assert.equal(pixels[offset], point.x);
            assert.equal(pixels[offset + 1], point.y);
            const cell = observation({ region: { left: x, top: y, width: 1, height: 1 } }, { ...first, bounds }).region;
            assert.ok(point.x >= cell.x && point.x < cell.x + cell.width);
            assert.ok(point.y >= cell.y && point.y < cell.y + cell.height);
        }
    }
    const crop = await observe({ frame_id: first.frame_id,
        region: { left: 1, top: 0, width: first.width - 1, height: first.height } });
    const detail = await observe({ frame_id: crop.frame_id,
        region: { left: 1, top: 1, width: 1, height: 1 } });
    const selected = readFileSync(detail.path);
    await act(detail.frame_id, { action: 'move', x: 0, y: 0 });
    assert.equal(readFileSync(events, 'utf8'), selected[0] + ',' + selected[1]);
});
