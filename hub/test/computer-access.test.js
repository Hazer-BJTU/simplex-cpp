import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { parse, stringify } from 'yaml';
import { ConfigurationStore, launchDocument, workerSnapshot } from '../src/configurations/store.ts';
import { snapshotConfigs } from '../src/configurations/session.ts';
import { bindManagedSession, completeManagedDispatch, managedRecordPath, markManagedDispatch } from '../src/launch/managed-sessions.ts';
import { workerDirectory } from '../src/computer/screenshots.ts';
import { defaultConfig, validateConfig } from '../src/config.ts';
import { HubState } from '../src/state/persist.ts';
import { startTestHub } from './helpers/hub.js';
import { connectWorker } from './helpers/worker.js';

const computerUse = { enabled: true, authorization: 'session', permissions: { mouse: true, keyboard: false } };
const off = { observe: false, mouse: false, keyboard: false };
const observe = { ...off, observe: true };
const mouse = { ...observe, mouse: true };
const spec = { launchConfig: 'local', workerConfig: 'desktop' };
const sessions = '/api/sessions';
const access = sessions + '/desk/computer-use';
const check = '/api/configurations/computer-use';

async function fixture(t, policy = computerUse) {
    let ctx = await startTestHub({ computerUse: policy });
    const { dataDir } = ctx.config;
    t.after(async () => { await ctx.hub.stop(); rmSync(dataDir, { recursive: true, force: true }); });
    const store = new ConfigurationStore(ctx.config);
    const yaml = store.read('worker', 'default').text + '\nhub_remote_call:\n  endpoint: "{{hub.tools_endpoint}}"\n'
        + '  tools:\n    - schema_file: computer-use.yaml\n';
    store.save('worker', 'desktop', yaml, null);
    const api = async (path, method = 'GET', body, expected = 200) => {
        const response = await fetch(ctx.base + path, { method, body: JSON.stringify(body),
            headers: { 'content-type': 'application/json' } });
        const result = await response.json();
        assert.equal(response.status, expected, JSON.stringify(result).slice(0, 300));
        return result;
    };
    return { ctx, store, api, dataDir, async restart(whileStopped) {
        await ctx.hub.stop();
        whileStopped?.();
        ctx = await startTestHub({ computerUse: policy, dataDir });
        return ctx;
    } };
}

test('desktop grants follow the session across restart, edits and deletion without modifying worker YAML', async t => {
    const { api, dataDir, store, restart } = await fixture(t);
    const list = await api('/api/configurations');
    assert.deepEqual(list.computerUse, { authorization: 'session', mouse: true, keyboard: false });
    const profile = await api(check, 'POST', spec);
    assert.equal(profile.deliveryMode, 'reference');
    assert.match(profile.warning, /modality_assist_model/);
    assert.match((await api(check, 'POST', { ...spec, workerConfig: 'default' })).observationBlocked, /computer_observe/);
    assert.match((await api(check, 'POST', { ...spec, launchConfig: 'docker' })).observationBlocked, /screenshotDirectory/);
    const created = await api(sessions, 'POST', { session: 'desk', spec, computerUse: mouse }, 201);
    assert.deepEqual(created.session.computer_use.access, mouse);
    assert.equal(created.session.spec.computerUse, undefined);
    const path = join(dataDir, 'sessions/desk/config/config.yaml');
    const snapshot = readFileSync(path, 'utf8');
    assert.doesNotMatch(snapshot, /computerUse/);
    store.remove('worker', 'desktop', store.read('worker', 'desktop').revision);
    await restart();
    const status = (await api(sessions + '/desk')).session.computer_use;
    assert.deepEqual(status.access, mouse);
    assert.equal((await api(check, 'POST', { session: 'desk' })).observationBlocked, undefined);
    const updated = await api(access, 'PUT', { revision: status.revision, computerUse: observe });
    assert.deepEqual(updated.session.computer_use.access, observe);
    await api(access, 'PUT', { revision: status.revision, computerUse: mouse }, 409);
    const revoked = await api(access, 'PUT', { revision: updated.session.computer_use.revision, computerUse: off });
    assert.deepEqual(revoked.session.computer_use.access, off);
    assert.equal(readFileSync(path, 'utf8'), snapshot);
    await api(access, 'PUT', { revision: revoked.session.computer_use.revision, computerUse: mouse });
    await api(sessions + '/desk', 'DELETE');
    const replacement = await api(sessions, 'POST', { session: 'desk' }, 201);
    assert.deepEqual(replacement.session.computer_use.access, off);
    await api(access, 'PUT', { revision: revoked.session.computer_use.revision, computerUse: mouse }, 409);
});

test('REST and panel socket enforce the same profile, device and stopped-session checks', async t => {
    const { ctx, api, dataDir } = await fixture(t);
    for (const invalid of [true, null, [], {}, { ...mouse, extra: 1 }, { ...mouse, observe: false },
        { ...observe, keyboard: true }, { ...mouse, mouse: 1 }]) {
        await api(sessions, 'POST', { session: 'desk', spec, computerUse: invalid }, 400);
    }
    for (const selection of [undefined, { ...spec, launchConfig: 'docker' }, { ...spec, workerConfig: 'default' }]) {
        await api(sessions, 'POST', { session: 'desk', spec: selection, computerUse: observe }, 400);
    }
    assert.ok(!existsSync(join(dataDir, 'sessions/desk/config')));
    const panel = await connectWorker(ctx.wsBase + '/panel/ws');
    try {
        panel.send({ type: 'create_session', session: 'desk', spec, computerUse: { ...mouse, keyboard: true } });
        assert.equal((await panel.waitFor(m => m.type === 'error')).error, 'invalid_session');
        panel.send({ type: 'create_session', session: 'desk', spec, computerUse: observe });
        const { session } = await panel.waitFor(m => m.type === 'created');
        assert.deepEqual(session.computer_use.access, observe);
        const record = ctx.hub.registry.require('desk');
        const edit = { revision: session.computer_use.revision, computerUse: mouse };
        const peer = await connectWorker(ctx.hub.supervisor.endpointsFor(record.id, record.token).events);
        try { await api(access, 'PUT', edit, 409); } finally { await peer.close(); }
        record.kind = 'headless';
        await api(access, 'PUT', edit, 403);
        record.kind = 'ordinary';
    } finally { await panel.close(); }
});

test('static and disabled policies refuse session grants, including through arbitrary launch metadata', async t => {
    for (const policy of [{ enabled: false }, { enabled: true, allowedSessions: ['other'] }]) {
        const { api } = await fixture(t, policy);
        await api(sessions, 'POST', { session: 'desk', spec, computerUse: observe }, 400);
        const { session } = await api(sessions, 'POST', { session: 'desk', spec: { ...spec, computerUse: mouse } }, 201);
        assert.ok(!session.computer_use?.access.observe);
        await api(access, 'PUT', { revision: 'ignored', computerUse: observe }, 403);
    }
});

test('mode changes require an explicit choice, and malformed persisted grants fail closed', async t => {
    const config = defaultConfig();
    assert.equal(config.computerUse.authorization, 'allowlist');
    config.computerUse.authorization = 'session';
    config.computerUse.allowedSessions = ['desk'];
    assert.throws(() => validateConfig(config), /allowedSessions/);
    config.computerUse.authorization = 'typo';
    assert.throws(() => validateConfig(config), /authorization/);
    const { api, dataDir, restart } = await fixture(t);
    await api(sessions, 'POST', { session: 'desk', spec, computerUse: mouse }, 201);
    await restart(() => {
        const path = join(dataDir, 'hub.json');
        const saved = JSON.parse(readFileSync(path, 'utf8'));
        saved.sessions[0].computer_use = { ...mouse, mouse: 'yes' };
        saved.sessions[0].spec.computerUse = mouse;
        writeFileSync(path, JSON.stringify(saved));
    });
    assert.deepEqual((await api(sessions + '/desk')).session.computer_use.access, off);
});

test('only declared routes can be granted and revocation works with an unreadable snapshot', async t => {
    const { store, api, dataDir } = await fixture(t);
    const file = store.read('worker', 'desktop');
    const single = file.text.replace('schema_file: computer-use.yaml',
        'name: inspect_screen\n      description: Inspect\n      route: computer/observe\n      argument_schema: {type: object}');
    store.save('worker', 'desktop', single, file.revision);
    assert.match((await api(check, 'POST', spec)).inputBlocked, /computer_act/);
    await api(sessions, 'POST', { session: 'desk', spec, computerUse: mouse }, 400);
    const created = await api(sessions, 'POST', { session: 'desk', spec, computerUse: observe }, 201);
    const revision = created.session.computer_use.revision;
    await api(access, 'PUT', { revision, computerUse: mouse }, 400);
    writeFileSync(join(dataDir, 'sessions/desk/config/config.yaml'), 'secret: [');
    await api(access, 'PUT', { revision, computerUse: observe }, 400);
    const revoked = await api(access, 'PUT', { revision, computerUse: off });
    assert.deepEqual(revoked.session.computer_use.access, off);
});

test('direct desktop tools require driver opt-in, work without an assistant and reject mixed delivery', async t => {
    const { store, api } = await fixture(t);
    const worker = parse(store.read('worker', 'desktop').text);
    worker.tools.intrinsic = ['hub_remote_call'];
    worker.hub_remote_call.tools = [{ schema_file: 'computer-use-direct.yaml' }];
    const endpoint = worker.providers[worker.driver_model].endpoint;
    const save = () => store.save('worker', 'desktop', stringify(worker), store.read('worker', 'desktop').revision);
    for (const flag of [undefined, false, 'true']) {
        endpoint.extras = { multimodal_tool_results: flag };
        save();
        assert.match((await api(check, 'POST', spec)).observationBlocked, /multimodal_tool_results/);
        await api(sessions, 'POST', { session: 'desk', spec, computerUse: observe }, 400);
    }
    endpoint.extras.multimodal_tool_results = true;
    save();
    assert.deepEqual(await api(check, 'POST', spec), { deliveryMode: 'direct' });
    const { session } = await api(sessions, 'POST', { session: 'desk', spec, computerUse: mouse }, 201);
    assert.deepEqual(session.computer_use.access, mouse);
    assert.deepEqual(await api(check, 'POST', { session: 'desk' }), { deliveryMode: 'direct' });

    const bundled = name => parse(readFileSync(new URL('../schemas/' + name + '.yaml', import.meta.url), 'utf8'));
    const reference = bundled('computer-use'), direct = bundled('computer-use-direct');
    assert.deepEqual(direct.map(d => d.argument_schema), reference.map(d => d.argument_schema));
    assert.doesNotMatch(JSON.stringify(direct), /modality_assist/);
    for (const pair of [[reference[0], direct[1]], [direct[0], reference[1]]]) {
        worker.hub_remote_call.tools = pair;
        save();
        assert.match((await api(check, 'POST', spec)).inputBlocked, /delivery mode/);
        await api(sessions, 'POST', { session: 'mixed', spec, computerUse: mouse }, 400);
    }
});

for (const legacy of ['computer/observe', 'computer/act']) {
    test(`blocks input but allows viewing when only ${legacy} uses legacy coordinates`, async t => {
        const { store, api } = await fixture(t, { ...computerUse, permissions: { mouse: true, keyboard: true } });
        const file = store.read('worker', 'desktop');
        const profile = parse(workerSnapshot(file.text));
        const tool = profile.hub_remote_call.tools.find(entry => entry.route === legacy);
        delete tool.argument_schema.properties.coordinate_space;
        store.save('worker', 'desktop', stringify(profile), file.revision);

        const preflight = await api(check, 'POST', spec);
        assert.equal(preflight.observationBlocked, undefined);
        assert.match(preflight.inputBlocked, /coordinate_space/);
        await api(sessions, 'POST', { session: 'desk', spec, computerUse: mouse }, 400);
        const { session } = await api(sessions, 'POST', { session: 'desk', spec, computerUse: observe }, 201);
        const revision = session.computer_use.revision;
        assert.equal((await api(check, 'POST', { session: 'desk' })).inputBlocked, preflight.inputBlocked);
        await api(access, 'PUT', { revision, computerUse: { ...observe, keyboard: true } }, 400);
        assert.deepEqual((await api(access, 'PUT', { revision, computerUse: off })).session.computer_use.access, off);
    });
}

test('a failed state write cannot publish a new grant or acknowledge a revocation', async t => {
    const { ctx, api, dataDir } = await fixture(t);
    const fail = () => t.mock.method(HubState.prototype, 'save', () => false, { times: 1 });
    fail();
    await api(sessions, 'POST', { session: 'desk', spec, computerUse: mouse }, 500);
    assert.equal(ctx.hub.registry.get('desk'), undefined);
    assert.equal(existsSync(join(dataDir, 'sessions/desk/config')), false);
    const created = await api(sessions, 'POST', { session: 'desk', spec, computerUse: mouse }, 201);
    const revision = created.session.computer_use.revision;
    fail();
    await api(access, 'PUT', { revision, computerUse: off }, 500);
    assert.deepEqual((await api(sessions + '/desk')).session.computer_use, created.session.computer_use);
    await api(access, 'PUT', { revision, computerUse: off });
});

test('failed creation restores an existing snapshot and its original selection on a selector-free retry', async t => {
    const { store, dataDir, api, restart } = await fixture(t);
    const original = { launchConfig: 'docker', workerConfig: 'default' };
    snapshotConfigs(store, 'desk', original);
    const read = () => ['launch.jsonc', 'config.yaml', 'source.json'].map(name =>
        readFileSync(join(dataDir, 'sessions/desk/config', name), 'utf8'));
    const before = read();
    t.mock.method(HubState.prototype, 'save', () => false, { times: 1 });
    await api(sessions, 'POST', { session: 'desk', spec, computerUse: mouse }, 500);
    assert.deepEqual(read(), before);
    await api(sessions, 'POST', { session: 'desk' }, 201);
    await restart();
    const { session } = await api(sessions + '/desk');
    assert.deepEqual(session.spec, original);
    assert.deepEqual(session.computer_use.access, off);
});

function bind(ctx, store, launch, worker) {
    const policy = launchDocument(store.read('launch', launch).text, ctx.config).management;
    return bindManagedSession(ctx.config, 'desk', policy, workerSnapshot(store.read('worker', worker).text));
}

for (const [launch, worker, blocker] of [['local', 'default', /computer_observe/], ['docker', 'desktop', /screenshotDirectory/]]) {
    test(`desktop checks use the bound ${launch} target and ${worker} configuration over the local snapshot`, async t => {
        const { api, store, ctx } = await fixture(t);
        const { session } = await api(sessions, 'POST', { session: 'desk', spec }, 201);
        bind(ctx, store, launch, worker);
        try {
            assert.match((await api(check, 'POST', { session: 'desk' })).observationBlocked, blocker);
            if (launch === 'docker') {
                assert.throws(() => workerDirectory(ctx.config, 'desk'), { code: 'screenshot_directory_unavailable' });
            }
            await api(access, 'PUT', { revision: session.computer_use.revision, computerUse: mouse }, 400);
            assert.deepEqual((await api(sessions + '/desk')).session.computer_use, session.computer_use);
        } finally {
            // No worker was launched. Shutdown must not probe a synthetic target.
            ctx.hub.registry.remove('desk');
        }
    });
}

test('a damaged binding cannot fall back to local declarations and still allows full revocation', async t => {
    const { api, ctx } = await fixture(t);
    const { session } = await api(sessions, 'POST', { session: 'desk', spec, computerUse: observe }, 201);
    const revision = session.computer_use.revision;
    writeFileSync(managedRecordPath(ctx.config, 'desk'), 'invalid');
    try {
        assert.ok((await api(check, 'POST', { session: 'desk' })).observationBlocked);
        await api(access, 'PUT', { revision, computerUse: mouse }, 400);
        const revoked = await api(access, 'PUT', { revision, computerUse: off });
        assert.deepEqual(revoked.session.computer_use.access, off);
    } finally { ctx.hub.registry.remove('desk'); }
});

test('pending root Job cleanup and unreconciled managed dispatch each fence grant edits', async t => {
    const { api, store, ctx, dataDir } = await fixture(t);
    const { session } = await api(sessions, 'POST', { session: 'desk', spec, computerUse: observe }, 201);
    const edit = { revision: session.computer_use.revision, computerUse: mouse };
    const current = ctx.hub.registry.require('desk');
    const saved = () => readFileSync(join(dataDir, 'hub.json'), 'utf8');
    const before = saved();
    current.process = { state: 'exited', windowsJob: 'pending', describe: () => ({
        state: 'exited', process_group_cleanup_pending: true,
    }) };
    try {
        await api(access, 'PUT', edit, 409);
        assert.equal(saved(), before);
        assert.deepEqual((await api(sessions + '/desk')).session.computer_use, session.computer_use);
    } finally { current.process = null; }
    const record = bind(ctx, store, 'local', 'desktop');
    record.lifecycle = { id: 'prior', revision: 1, dispatch: 'prepared' };
    markManagedDispatch(ctx.config, 'desk', record);
    ctx.hub.supervisor.restoreProcess(current, null, record);
    assert.equal(current.process, null);
    try {
        await api(access, 'PUT', edit, 409);
        assert.equal(saved(), before);
        assert.deepEqual((await api(sessions + '/desk')).session.computer_use, session.computer_use);
        completeManagedDispatch(ctx.config, 'desk', record);
        assert.deepEqual((await api(access, 'PUT', edit)).session.computer_use.access, mouse);
    } finally { ctx.hub.registry.remove('desk'); }
});

test('desktop preflight, creation and editing require complete declarations and allow custom names', async t => {
    const { store, api } = await fixture(t);
    const inspect = { name: 'inspect_screen', route: 'computer/observe', description: 'Inspect the screen.',
        argument_schema: { type: 'object' } };
    const act = { ...inspect, name: 'drive_pointer', route: 'computer/act' };
    const yaml = store.read('worker', 'default').text + '\nhub_remote_call:\n  endpoint: "{{hub.tools_endpoint}}"\n';
    const save = entries => store.save('worker', 'desktop',
        yaml + '  tools: ' + JSON.stringify(entries) + '\n', store.read('worker', 'desktop').revision);
    for (const invalid of [{ route: inspect.route }, { ...inspect, name: '' }, { ...inspect, name: 'bad name' },
        { ...inspect, description: ' ' }, { ...inspect, argument_schema: [] },
        { ...inspect, argument_schema: { type: 'string' } }, { ...inspect, extra: true },
        { ...inspect, argument_schema: { type: 'object', properties: [] } },
        { ...inspect, argument_schema: { type: 'object', properties: { region: 0 } } },
        { ...inspect, argument_schema: { type: 'object', anyOf: [{}] } },
        { ...inspect, argument_schema: { type: 'object', unknown: 'field' } },
        { ...inspect, argument_schema: { type: 'object', required: ['unknown'] } }]) {
        save([invalid, act]);
        assert.match((await api(check, 'POST', spec)).observationBlocked, /computer_observe/);
    }
    save([{ route: inspect.route }, { route: act.route }]);
    await api(sessions, 'POST', { session: 'desk', spec, computerUse: mouse }, 400);
    const { session } = await api(sessions, 'POST', { session: 'desk', spec }, 201);
    await api(access, 'PUT', { revision: session.computer_use.revision, computerUse: observe }, 400);
    save([inspect, { route: act.route }]);
    assert.match((await api(check, 'POST', spec)).inputBlocked, /computer_act/);
    await api(sessions, 'POST', { session: 'input', spec, computerUse: mouse }, 400);
    save([inspect, act]);
    const valid = await api(sessions, 'POST', { session: 'custom', spec, computerUse: mouse }, 201);
    assert.deepEqual(valid.session.computer_use.access, mouse);

    const unit = { type: 'string', description: 'Units.', enum: ['normalized'] };
    const schema = { type: 'object', properties: { coordinate_space: unit } };
    // An optional field with no default can still be omitted for pixel coordinates.
    save([inspect, { ...act, argument_schema: schema }]);
    assert.equal((await api(check, 'POST', spec)).inputBlocked, undefined);
    const normalized = { ...act, name: 'normalized_input', argument_schema: { ...schema, required: ['coordinate_space'] } };
    save([inspect, normalized]);
    assert.match((await api(check, 'POST', spec)).inputBlocked, /coordinate_space/);
    save([inspect, normalized, act]);
    assert.equal((await api(check, 'POST', spec)).inputBlocked, undefined);
});
