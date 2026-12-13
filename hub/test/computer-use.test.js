import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { it } from 'node:test';
import { parseConfigText, validateConfig } from '../src/config.ts';
import { ConfigurationStore, launchDocument } from '../src/configurations/store.ts';
import { snapshotConfigs } from '../src/configurations/session.ts';
import { ComputerService } from '../src/computer/service.ts';
import { clearOrphans, screenshotRoot, workerDirectory } from '../src/computer/screenshots.ts';
import { robotDesktop } from '../src/computer/desktop.ts';
import { createLogger } from '../src/log.ts';
import { startTestHub, testConfig } from './helpers/hub.js';
import { connectWorker, workerEvent } from './helpers/worker.js';

const policy = { enabled: true, allowedSessions: ['one', 'two'], permissions: { mouse: true, keyboard: true } };
const desktop = { x: -800, y: 20, width: 800, height: 600 };

function fixture(t, options = {}, implementation) {
    const config = testConfig({ computerUse: { ...policy, ...options } });
    const calls = [];
    const service = new ComputerService(config, createLogger({ level: 'silent' }),
        implementation ?? (async (job, signal, validate, sent) => {
            validate();
            calls.push(job);
            if (job.input) sent();
            const bounds = job.region ?? desktop;
            return { width: bounds.width / 2, height: bounds.height / 2, bounds, layout: 'main', png: Buffer.from('test') };
        }));
    t.after(async () => {
        await service.close();
        rmSync(config.dataDir, { recursive: true, force: true });
    });
    service.start();

    function client(id, kind = 'ordinary') {
        const lifetime = new AbortController();
        const caller = { id, kind, runSignal: () => lifetime.signal };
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
    for (const op of ['observe', 'act']) {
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

it('binds immutable captures to one run and maps a crop on a negative-origin desktop', async t => {
    const { observe, act, calls, finish, client } = fixture(t);
    const first = await observe();
    const second = client('two');
    assert.equal(readFileSync(first.path, 'utf8'), 'test');
    assert.equal(first.width, 400);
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
        return { width: 1, height: 1, bounds: desktop, layout: 'primary', png: Buffer.of(1) };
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
        return { width: 1, height: 1, bounds: desktop, layout: 'primary', png: Buffer.of(1) };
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
    clearOrphans(screenshotRoot(config));
    assert.deepEqual(readdirSync(dirname(first.path)), ['unrelated.png']);
    const link = join(config.dataDir, 'linked');
    symlinkSync(dirname(first.path), link, 'junction');
    assert.throws(() => clearOrphans(link), /unsafe/);
    for (const patch of [{ enabled: 'yes' }, { allowedSessions: ['../other'] },
        { permissions: { keyboard: 1 } }, { screenshots: { ttlSeconds: -1 } }]) {
        const invalid = structuredClone(config);
        Object.assign(invalid.computerUse, patch);
        assert.throws(() => validateConfig(invalid), /computerUse/);
    }
});

it('handles missing optional native modules without loading them into the Hub', async t => {
    const { config } = fixture(t);
    mkdirSync(join(config.dataDir, 'computer-use'));
    await assert.rejects(robotDesktop(config.dataDir)({}, new AbortController().signal, () => {}, () => {}),
        error => ['backend_unavailable', 'unsupported_environment'].includes(error.code));
});
