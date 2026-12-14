import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { ConfigurationStore } from '../src/configurations/store.ts';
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
    assert.match((await api(check, 'POST', spec)).warning, /modality_assist_model/);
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

test('a failed state write cannot publish a new grant or acknowledge a revocation', async t => {
    const { ctx, api } = await fixture(t);
    const fail = () => t.mock.method(HubState.prototype, 'save', () => false, { times: 1 });
    fail();
    await api(sessions, 'POST', { session: 'desk', spec, computerUse: mouse }, 500);
    assert.equal(ctx.hub.registry.get('desk'), undefined);
    const created = await api(sessions, 'POST', { session: 'desk', spec, computerUse: mouse }, 201);
    const revision = created.session.computer_use.revision;
    fail();
    await api(access, 'PUT', { revision, computerUse: off }, 500);
    assert.deepEqual((await api(sessions + '/desk')).session.computer_use, created.session.computer_use);
    await api(access, 'PUT', { revision, computerUse: off });
});
