import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { defaultConfig, parseConfigText, validateConfig } from '../src/config.ts';
import { ConfigurationStore, launchDocument } from '../src/configurations/store.ts';

test('configuration library preserves text, guards revisions and survives restart', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'simplex-config-'));
    try {
        const config = { ...defaultConfig(), dataDir };
        const store = new ConfigurationStore(config);
        const initial = store.read('worker', 'default');
        assert.match(initial.text, /\{\{hub.events_endpoint\}\}/);
        const edited = '# Operator comment\n' + initial.text;
        const saved = store.save('worker', 'default', edited, initial.revision);
        assert.throws(() => store.save('worker', 'default', initial.text, initial.revision), /changed/);
        assert.equal(new ConfigurationStore(config).read('worker', 'default').text, edited);
        store.save('worker', 'copy', edited, null);
        assert.throws(() => store.read('worker', '../escape'), /Invalid/);
        assert.throws(() => store.save('worker', 'bad', 'driver_model: absent', null), /providers/);
        assert.throws(() => store.remove('worker', 'default', initial.revision), /changed/);
        store.remove('worker', 'copy', saved.revision);
        assert.deepEqual(store.list('worker'), ['default']);
    } finally { rmSync(dataDir, { recursive: true, force: true }); }
});

test('bundled worker template stays aligned with canonical load template', () => {
    assert.equal(readFileSync(new URL('../schemas/worker.yaml', import.meta.url), 'utf8'),
        readFileSync(new URL('../../load/schemas/config.example.yaml', import.meta.url), 'utf8'));
});

import { snapshotConfigs, sessionLaunch, launchEndpoints } from '../src/configurations/session.ts';
import { prepareSessionConfig } from '../src/launch/config-file.ts';
import { parseDocument } from 'yaml';

test('Hub expands bundled tool files in order only in the managed and local session snapshots', t => {
    const dataDir = mkdtempSync(join(tmpdir(), 'simplex-tool-files-'));
    t.after(() => rmSync(dataDir, { recursive: true, force: true }));
    const config = { ...defaultConfig(), dataDir };
    const store = new ConfigurationStore(config);
    const desktop = parseDocument(readFileSync(new URL('../schemas/computer-use.yaml', import.meta.url), 'utf8')).toJS();
    const custom = { name: 'info', route: 'session/info', description: 'Inspect this session.',
        argument_schema: { type: 'object', properties: {}, additionalProperties: false } };
    const source = store.read('worker', 'default').text + '\n# Operator note\nopaque_id: 9007199254740993\nhub_remote_call:\n'
        + '  endpoint: "{{hub.tools_endpoint}}"\n  tools:\n    - builtin: plan\n'
        + '    - schema_file: computer-use.yaml\n    - ' + JSON.stringify(custom) + '\n';
    const saved = store.save('worker', 'desktop', source, null);
    store.save('launch', 'legacy', JSON.stringify({ launcher: { kind: 'command', command: ['custom-worker', '{config}'] } }), null);
    for (const launchConfig of ['local', 'docker', 'legacy']) {
        snapshotConfigs(store, launchConfig, { launchConfig, workerConfig: 'desktop' });
        const file = join(dataDir, 'sessions', launchConfig, 'config/config.yaml');
        const text = readFileSync(file, 'utf8');
        assert.match(text, /# Operator note/);
        assert.match(text, /opaque_id: 9007199254740993/);
        assert.doesNotMatch(text, /schema_file|computer-use\.yaml/);
        const worker = parseDocument(text).toJS();
        assert.deepEqual(worker.hub_remote_call.tools, [{ builtin: 'plan' }, ...desktop, custom]);
        assert.equal(worker.hub_remote_call.endpoint, '{{hub.tools_endpoint}}');
        if (launchConfig === 'legacy') assert.equal(worker.persistence.directory, join(dataDir, 'sessions', launchConfig));
    }
    assert.deepEqual(store.read('worker', 'desktop'), saved);
    assert.equal(saved.text, source);
    store.remove('worker', 'desktop', saved.revision);
    const endpoints = { events: 'ws://localhost/events', confirm: 'ws://localhost/confirm', tools: 'ws://localhost/tools' };
    const rendered = prepareSessionConfig({ config, sessionId: 'legacy', rawSpec: {}, endpoints });
    assert.deepEqual(rendered.document.hub_remote_call.tools, [{ builtin: 'plan' }, ...desktop, custom]);
    assert.equal(rendered.document.hub_remote_call.endpoint, endpoints.tools);
});

test('worker validation and snapshot replacement reject invalid tool imports before publication', t => {
    const dataDir = mkdtempSync(join(tmpdir(), 'simplex-tool-files-'));
    t.after(() => rmSync(dataDir, { recursive: true, force: true }));
    const store = new ConfigurationStore({ ...defaultConfig(), dataDir });
    const original = store.read('worker', 'default').text;
    const selection = { launchConfig: 'local', workerConfig: 'default' };
    const file = join(dataDir, 'sessions/demo/config/config.yaml');
    snapshotConfigs(store, 'demo', selection);
    assert.equal(readFileSync(file, 'utf8'), original);
    const ref = { schema_file: 'computer-use.yaml' };
    const source = tools => original + '\nhub_remote_call:\n  endpoint: "{{hub.tools_endpoint}}"\n  tools: '
        + JSON.stringify(tools) + '\n';
    for (const tools of [ref, [ref, ref], [{ builtin: 'computer_act' }, ref],
        [ref, { name: 'computer_observe', description: 'Duplicate', route: 'other', argument_schema: { type: 'object' } }],
        [{ ...ref, builtin: 'plan' }], [{ ...ref, name: 'override' }], [{ schema_file: null }],
        ...['', 'missing.yaml', 'worker.yaml', '../schemas/computer-use.yaml', '/absolute.yaml',
            'C:/local.yaml', '..\\file.yaml', 'https://example.com/remote.yaml'].map(schema_file => [{ schema_file }])]) {
        assert.throws(() => store.validate('worker', source(tools)),
            error => error.status === 400 && error.message.includes('hub_remote_call.tools'));
    }
    assert.throws(() => store.save('worker', 'bad', source([ref, ref]), null), /duplicates/);
    assert.ok(!store.list('worker').includes('bad'));
    const large = source([ref]);
    assert.throws(() => store.validate('worker', large + '#'.padEnd(1024 * 1024 - Buffer.byteLength(large), 'x')),
        { status: 413 });
    // A host editor can change a saved file after validation.
    writeFileSync(store.path('worker', 'default'), source([{ schema_file: 'missing.yaml' }]));
    assert.throws(() => snapshotConfigs(store, 'demo', selection, true), /schema_file/);
    assert.equal(readFileSync(file, 'utf8'), original);
});

test('Docker template targets an existing managed container and snapshots it independently', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'simplex-config-'));
    try {
        const config = { ...defaultConfig(), dataDir };
        const store = new ConfigurationStore(config);
        const initial = store.read('launch', 'docker');
        assert.ok(!initial.text.includes('"launcher"'), 'the Docker template must not carry a legacy launcher');
        const launch = launchDocument(initial.text, config);
        assert.equal(launch.management.target.kind, 'docker');
        assert.equal(launch.management.target.command, 'docker');
        assert.deepEqual(launch.management.target.args, []);
        assert.equal(launch.management.target.container, 'simplex-worker');
        assert.deepEqual(launch.management.target.preflight, {
            enabled: true, timeoutMs: 5000, container: true, executable: true,
            endpoint: { enabled: true, channels: ['events'] },
        });
        assert.equal(launch.management.executable, 'simplex');
        assert.equal(launch.management.root, '/var/lib/simplex/allocations');
        assert.equal(launch.launcher.kind, 'command', 'an internal compatibility router supplies the launcher');
        const document = parseConfigText(initial.text, 'docker.jsonc');
        document.management.target.container = 'first-container';
        const edited = store.save('launch', 'docker', JSON.stringify(document), initial.revision);
        snapshotConfigs(store, 'docker-selected', { launchConfig: 'docker', workerConfig: 'default' });
        document.management.target.container = 'second-container';
        store.save('launch', 'docker', JSON.stringify(document), edited.revision);
        assert.equal(sessionLaunch(config, 'docker-selected').launch.management.target.container,
            'first-container');
    } finally { rmSync(dataDir, { recursive: true, force: true }); }
});

test('session snapshots preserve selected files, optional omissions and live endpoints', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'simplex-config-'));
    try {
        const config = { ...defaultConfig(), dataDir };
        const store = new ConfigurationStore(config);
        const worker = store.read('worker', 'default');
        const doc = parseDocument(worker.text);
        doc.delete('modality_assist_model');
        doc.delete('security');
        doc.delete('hub_remote_call');
        doc.set('custom_future_field', { kept: true });
        store.save('worker', 'default', doc.toString(), worker.revision);
        snapshotConfigs(store, 'demo', { launchConfig: 'local', workerConfig: 'default' });
        const launch = sessionLaunch(config, 'demo');
        assert.equal(launch.launch.launcher.command[0], 'simplex');
        store.remove('launch', 'local', store.read('launch', 'local').revision);
        assert.equal(sessionLaunch(config, 'demo').launch.launcher.command[0], 'simplex');
        const endpoints = { events: 'ws://localhost:1234/agent/demo/events?token=x', confirm: 'ws://localhost:1234/agent/demo/confirm?token=x', tools: 'ws://localhost:1235/agent/demo/tools?token=x' };
        config.worker.systemPromptFile = 'prompts/hub-override.yaml';
        const rendered = prepareSessionConfig({ config, sessionId: 'demo', rawSpec: {}, endpoints });
        assert.equal(rendered.spec.systemPromptFile, undefined);
        assert.equal(Object.hasOwn(rendered.document.worker, 'system_prompt_file'), false);
        assert.equal(rendered.document.client.endpoint, endpoints.events);
        assert.equal(rendered.document.persistence.directory, join(dataDir, 'sessions/demo'));
        assert.equal(rendered.document.security, undefined);
        assert.equal(rendered.document.hub_remote_call, undefined);
        assert.equal(rendered.spec.modalityAssistProvider, null);
        assert.deepEqual(rendered.document.custom_future_field, { kept: true });
        const proxy = launchEndpoints(endpoints, { ...launch.launch, endpoints: { events: 'wss://example.test/prefix' } });
        assert.equal(proxy.events, 'wss://example.test/prefix/agent/demo/events?token=x');
        assert.equal(proxy.tools, endpoints.tools);
    } finally { rmSync(dataDir, { recursive: true, force: true }); }
});

import { startTestHub } from './helpers/hub.js';

test('authenticated configuration API and session selection retain independent snapshots', async () => {
    const ctx = await startTestHub({ panel: { token: 'test-secret' } });
    const api = async (path, method = 'GET', body) => {
        const response = await fetch(ctx.base + path, {
            method, headers: { Authorization: 'Bearer test-secret', 'Content-Type': 'application/json' },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        return { status: response.status, body: await response.json() };
    };
    try {
        assert.equal((await fetch(ctx.base + '/api/configurations')).status, 401);
        assert.deepEqual((await api('/api/configurations')).body, { launch: ['docker', 'local'], worker: ['default'] });
        for (const kind of ['launch', 'worker']) {
            assert.equal((await api(`/api/configurations/${kind}/template?source=deployment`)).status, 400);
        }
        const file = (await api('/api/configurations/launch/local')).body;
        const preview = await api('/api/configurations/preview', 'POST', { launch: file.text });
        assert.equal(new URL(preview.body.endpoints.events).port, String(ctx.port));
        const selected = { launchConfig: 'local', workerConfig: 'default' };
        assert.equal((await api('/api/sessions', 'POST', { session: 'selected', spec: selected })).status, 201);
        const path = join(ctx.config.dataDir, 'sessions/selected/config/launch.jsonc');
        const snapshot = readFileSync(path, 'utf8');
        assert.equal((await api('/api/configurations/launch/local', 'PUT', { text: '// Changed\n' + file.text, revision: file.revision })).status, 200);
        assert.equal(readFileSync(path, 'utf8'), snapshot);
        assert.equal((await api('/api/sessions/selected/configurations', 'POST', selected)).status, 200);
        assert.match(readFileSync(path, 'utf8'), /^\/\/ Changed/);
        const session = ctx.hub.registry.get('selected');
        session.process = { state: 'running' };
        assert.equal((await api('/api/sessions/selected/configurations', 'POST', selected)).status, 409);
        session.process = null;
    } finally {
        await ctx.hub.stop();
        rmSync(ctx.config.dataDir, { recursive: true, force: true });
    }
});

test('configuration mutation APIs reject malformed field types without publishing files', async () => {
    const ctx = await startTestHub({ panel: { token: 'test-secret' } });
    const api = async (path, method, body) => {
        const response = await fetch(ctx.base + path, {
            method, headers: { Authorization: 'Bearer test-secret', 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
        });
        return response.status;
    };
    try {
        const store = new ConfigurationStore(ctx.config);
        const original = store.read('launch', 'local');
        for (const id of [null, undefined, [], 12, {}]) {
            assert.equal(await api('/api/configurations/launch/local/rename', 'POST',
                { id, revision: original.revision }), 400);
        }
        assert.equal(await api('/api/configurations/launch/local/rename', 'POST',
            { id: 'new-name', revision: [] }), 400);
        assert.equal(await api('/api/configurations/launch/new-name', 'PUT',
            { text: [], revision: null }), 400);
        assert.equal(await api('/api/configurations/launch/local', 'DELETE',
            { revision: null }), 400);
        assert.equal(await api('/api/configurations/launch/validate', 'POST',
            { text: 1 }), 400);
        assert.equal(await api('/api/configurations/preview', 'POST',
            { launch: {} }), 400);
        assert.deepEqual(store.list('launch'), ['docker', 'local']);
        assert.equal(store.read('launch', 'local').revision, original.revision);
    } finally {
        await ctx.hub.stop();
        rmSync(ctx.config.dataDir, { recursive: true, force: true });
    }
});

test('orphan snapshots can be recreated and published source wins after restart', async () => {
    let ctx = await startTestHub({ panel: { token: 'test-secret' } });
    const dataDir = ctx.config.dataDir;
    const create = async (id, selected) => {
        const response = await fetch(ctx.base + '/api/sessions', {
            method: 'POST',
            headers: { Authorization: 'Bearer test-secret', 'Content-Type': 'application/json' },
            body: JSON.stringify({ session: id, spec: selected }),
        });
        return response.status;
    };
    try {
        const store = new ConfigurationStore(ctx.config);
        const original = { launchConfig: 'local', workerConfig: 'default' };
        snapshotConfigs(store, 'orphan', original);
        await ctx.hub.stop();
        writeFileSync(join(dataDir, 'hub.json'), '{broken');
        ctx = await startTestHub({ dataDir, panel: { token: 'test-secret' } });
        assert.equal(await create('orphan', original), 201);
        assert.equal(ctx.hub.registry.get('orphan').spec.launchConfig, 'local');
        await ctx.hub.stop();

        // Simulate a crash after snapshot replacement but before hub.json
        // records the new selectors. The next restore must describe the
        // snapshot that will actually launch.
        const replacement = { launchConfig: 'docker', workerConfig: 'default' };
        snapshotConfigs(new ConfigurationStore(ctx.config), 'orphan', replacement, true);
        ctx = await startTestHub({ dataDir, panel: { token: 'test-secret' } });
        assert.equal(ctx.hub.registry.get('orphan').spec.launchConfig, 'docker');
    } finally {
        await ctx.hub.stop();
        rmSync(dataDir, { recursive: true, force: true });
    }
});

import { fileURLToPath } from 'node:url';
import { until } from './helpers/worker.js';

test('selected launchers run independently and survive Hub restart without library files', async () => {
    let ctx = await startTestHub();
    const dataDir = ctx.config.dataDir;
    try {
        const store = new ConfigurationStore(ctx.config);
        for (const [name, threads] of [['one', 2], ['two', 3]]) {
            const launch = parseConfigText(store.template('launch'), 'template');
            // This scenario verifies legacy arbitrary command launchers.
            delete launch.management;
            launch.launcher = { kind: 'command', args: [] };
            launch.launcher.command = [process.execPath, fileURLToPath(new URL('./fixtures/fake-worker.js', import.meta.url)),
                '--config', '{config}', '--session', '{session}', '--threads', '{threads}'];
            launch.worker.threads = threads;
            launch.env = { CONFIG_TEST_SECRET: 'not-in-session-metadata' };
            store.save('launch', name, JSON.stringify(launch), null);
            snapshotConfigs(store, name, { launchConfig: name, workerConfig: 'default' });
            const session = ctx.hub.registry.create(name, { launchConfig: name, workerConfig: 'default' });
            const result = await ctx.hub.supervisor.start(session);
            assert.equal(result.ok, true, result.error);
            assert.equal(JSON.stringify(result).includes('not-in-session-metadata'), false);
            assert.equal(JSON.stringify(session.describe()).includes('not-in-session-metadata'), false);
            await until(() => session.connected, { label: `${name} worker connects` });
            // The observable spec and spawned process both originate in the selected snapshot.
            assert.equal(session.spec.threads, threads);
            assert.ok(session.process.pid > 0);
            assert.equal((await ctx.hub.supervisor.stop(session)).ok, true);
            store.remove('launch', name, store.read('launch', name).revision);
        }
        await ctx.hub.stop();
        ctx = await startTestHub({ dataDir });
        const restored = ctx.hub.registry.get('one');
        assert.ok(restored);
        assert.equal(restored.spec.launchConfig, 'one');
        const result = await ctx.hub.supervisor.start(restored);
        assert.equal(result.ok, true, result.error);
        await until(() => restored.connected, { label: 'restored worker connects' });
        assert.equal(restored.spec.threads, 2);
        assert.equal((await ctx.hub.supervisor.stop(restored)).ok, true);
    } finally {
        await ctx.hub.stop();
        rmSync(dataDir, { recursive: true, force: true });
    }
});

import { loadConfig } from '../src/config.ts';

test('startup discovers configuration inside the selected persistent root', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'simplex-config-'));
    try {
        const file = join(dataDir, 'hub.config.jsonc');
        writeFileSync(file, '{ "listen": { "port": 9123 }, "worker": { "threads": 4 } }');
        const loaded = loadConfig({ overrides: { dataDir } });
        assert.equal(loaded.file, file);
        assert.equal(loaded.config.listen.port, 9123);
        assert.equal(loaded.config.worker.threads, 4);
        assert.equal(loaded.config.dataDir, dataDir);
    } finally { rmSync(dataDir, { recursive: true, force: true }); }
});

test('templates reject deployment copying and keep local defaults independent', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'simplex-config-'));
    try {
        const config = defaultConfig();
        config.dataDir = dataDir;
        config.mock.enabled = true;
        config.worker.hubRemoteCall = false;
        config.worker.threads = 6;
        config.worker.connectHost = '172.17.0.1';
        config.launcher = { ...config.launcher, kind: 'command', command: ['wrapper', '{config}'] };
        const store = new ConfigurationStore(config);
        assert.throws(() => store.template('launch', 'deployment'), /Unknown template source/);
        assert.throws(() => store.template('worker', 'deployment'), /Unknown template source/);
        for (const source of ['default', 'managed']) {
            const text = store.template('launch', source);
            const raw = parseConfigText(text, 'template');
            assert.equal(raw.launcher, undefined);
            assert.equal(raw.worker.bin, undefined);
            const launch = launchDocument(text, config);
            assert.equal(launch.management.executable, 'simplex');
            assert.equal(launch.worker.threads, 1);
        }
        const worker = parseDocument(store.template('worker')).toJS();
        assert.notEqual(worker.driver_model, 'mock');
        const local = launchDocument('{"launcher":{"kind":"command","command":["simplex","run"]}}', config);
        assert.equal(local.worker.threads, 1);
        assert.equal(local.worker.connectHost, '');
        assert.throws(() => launchDocument('{"launcher":{"kind":"simplex-worker"}}', config), /worker.bin/);
        assert.throws(() => store.validate('worker', store.template('worker').replace('state: state', 'state: ../outside')), /relative child/);
    } finally { rmSync(dataDir, { recursive: true, force: true }); }
});

import { buildCommandInvocation } from '../src/launch/command.ts';

test('Docker template resolves a Hub-local cwd and rejects an unusable preflight policy', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'simplex-config-'));
    try {
        const config = { ...defaultConfig(), dataDir };
        const store = new ConfigurationStore(config);
        const text = store.read('launch', 'docker').text;
        assert.ok(!text.includes('__HUB_CWD__'));
        const launch = launchDocument(text, config);
        assert.ok(isAbsolute(launch.management.cwd));
        assert.throws(() => store.template('worker', 'docker'), /launch template/);
        const management = (target, root = '/target/root') => JSON.stringify({
            management: { target, executable: 'simplex', cwd: dataDir, env: {}, root },
        });
        assert.throws(() => launchDocument(management({
            kind: 'docker', command: 'docker', args: [], container: 'container',
            preflight: { endpoint: { channels: ['events', 'unknown'] } },
        }), config), /preflight\.endpoint\.channels/);
        assert.throws(() => launchDocument(management({ kind: 'local', preflight: {} }),
            config), /preflight is only valid/);
        assert.throws(() => launchDocument(management({
            kind: 'docker', command: 'docker', args: [], container: 'container',
            preflight: { timeoutMs: 0 },
        }), config), /preflight\.timeoutMs/);
    } finally { rmSync(dataDir, { recursive: true, force: true }); }
});

test('default worker template is provider-neutral with optional settings commented in place', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'simplex-config-'));
    try {
        const store = new ConfigurationStore({ ...defaultConfig(), dataDir });
        for (const text of [store.template('worker'), store.read('worker', 'default').text]) {
            const doc = parseDocument(text).toJS();
            assert.equal(doc.driver_model, 'YOUR_PROVIDER');
            assert.equal(doc.providers.YOUR_PROVIDER.plugin, 'YOUR_PROVIDER_PLUGIN');
            assert.equal(doc.providers.YOUR_PROVIDER.model, 'YOUR_MODEL');
            assert.equal(doc.modality_assist_model, undefined);
            assert.equal(Object.hasOwn(doc.worker, 'system_prompt_file'), false);
            assert.equal(doc.hub_remote_call, undefined);
            assert.doesNotMatch(text, /deepseek|127\.0\.0\.1|\/chat\/completions|\/agent\//i);
            assert.match(text, /# modality_assist_model: YOUR_ASSIST_PROVIDER/);
            assert.match(text, /#   endpoint: "\{\{hub.tools_endpoint\}\}"/);
            assert.ok(text.indexOf('# modality_assist_model:') < text.indexOf('\nclient:'));
            assert.ok(text.indexOf('# hub_remote_call:') < text.indexOf('\nsecurity:'));
        }
    } finally { rmSync(dataDir, { recursive: true, force: true }); }
});


test('new local template binds management while saved legacy profiles remain unchanged', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'simplex-local-policy-'));
    try {
        const config = { ...defaultConfig(), dataDir };
        const store = new ConfigurationStore(config);
        const seeded = store.read('launch', 'local');
        const managed = launchDocument(seeded.text, config);
        assert.equal(managed.management.target.kind, 'local');
        assert.equal(managed.management.executable, 'simplex');
        assert.equal(managed.management.root, `${dataDir}-workers`);
        const legacy = '// Existing operator launcher\n' + JSON.stringify({
            launcher: { kind: 'command', command: ['custom-worker', '{config}'] },
        });
        store.save('launch', 'local', legacy, seeded.revision);
        const restarted = new ConfigurationStore(config);
        assert.equal(restarted.read('launch', 'local').text, legacy);
        assert.equal(launchDocument(restarted.read('launch', 'local').text, config).management, undefined);
    } finally { rmSync(dataDir, { recursive: true, force: true }); }
});

test('host editor accepts only a saved library file and administrator-owned argv', async t => {
    const scratch = mkdtempSync(join(tmpdir(), 'simplex editor '));
    const output = join(scratch, 'argv.json');
    const editor = { command: process.execPath, args: ['-e',
        'const fs = require("node:fs"); fs.writeFileSync(process.argv[1]+".tmp", JSON.stringify(process.argv.slice(2))); fs.renameSync(process.argv[1]+".tmp", process.argv[1])',
        output, 'literal $HOME', '{file}'] };
    const ctx = await startTestHub({ panel: { token: 'test-secret', editor } });
    t.after(async () => {
        await ctx.hub.stop();
        rmSync(scratch, { recursive: true, force: true });
        rmSync(ctx.config.dataDir, { recursive: true, force: true });
    });
    const headers = { authorization: 'Bearer test-secret', 'content-type': 'application/json' };
    const url = ctx.base + '/api/configurations/worker/default/open';
    const post = (id, body) => fetch(ctx.base + '/api/configurations/worker/' + id + '/open', {
        method: 'POST', headers, body: JSON.stringify(body),
    });
    assert.equal((await fetch(url, { method: 'POST' })).status, 401);
    assert.equal((await fetch(url, { method: 'POST', headers: { authorization: headers.authorization } })).status, 415);
    assert.equal((await post('default', { command: 'anything' })).status, 400);
    assert.equal((await post('..%2Fother', {})).status, 400);
    assert.equal((await post('missing', {})).status, 404);
    assert.equal((await (await fetch(ctx.base + '/api/configurations', { headers })).json()).editorAvailable, true);
    assert.equal((await post('default', {})).status, 200);
    const path = join(ctx.config.dataDir, 'configs', 'worker', 'default.yaml');
    // The endpoint acknowledges spawn before the child writes the file.
    const deadline = Date.now() + 5000;
    while (!existsSync(output) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
    assert.deepEqual(JSON.parse(readFileSync(output, 'utf8')), ['literal $HOME', path]);
    const store = new ConfigurationStore(ctx.config);
    const saved = store.save('worker', 'template', store.read('worker', 'default').text, null);
    const source = await fetch(ctx.base + '/api/configurations/worker/template/source', { headers });
    assert.deepEqual(await source.json(), { ...saved, path: store.path('worker', 'template') });
    ctx.config.panel.editor = { command: join(scratch, 'missing-editor') };
    assert.equal((await post('default', {})).status, 503);
    delete ctx.config.panel.editor;
    assert.equal((await post('default', {})).status, 409);
});

test('host editor settings reject invalid executable and argument specifications', () => {
    for (const editor of [null, {}, { command: '' }, { command: 'x', args: {} },
        { command: 'x', args: ['{file}', '{file}'] }, { command: 'x', args: ['--some-option'] },
        { command: 'x', shell: true }]) {
        const config = defaultConfig();
        config.panel.editor = editor;
        assert.throws(() => validateConfig(config), /panel.editor/);
    }
});

test('Windows host editor opens saved files through PATH and absolute batch launchers', {
    skip: process.platform !== 'win32',
}, async t => {
    const scratch = mkdtempSync(join(tmpdir(), 'simplex editor 🐈 %TEMP% & (!) '));
    const bin = join(scratch, 'VS Code; test', 'bin');
    mkdirSync(bin, { recursive: true });
    const previousPath = process.env.PATH;
    const previousExtensions = process.env.PATHEXT;
    process.env.PATH = `"${bin}"`;
    process.env.PATHEXT = '.COM;.EXE;.BAT;.CMD';
    t.after(() => {
        if (previousPath === undefined) delete process.env.PATH;
        else process.env.PATH = previousPath;
        if (previousExtensions === undefined) delete process.env.PATHEXT;
        else process.env.PATHEXT = previousExtensions;
        rmSync(scratch, { recursive: true, force: true });
    });

    // The VS Code distribution has both a POSIX script and a batch file that forwards %*.
    writeFileSync(join(bin, 'code'), '#!/bin/sh\n');
    const batch = `@echo off\r\n"${process.execPath.replaceAll('%', '%%')}" "%~dp0record.cjs" %*\r\n`;
    writeFileSync(join(bin, 'code.cmd'), batch);
    writeFileSync(join(bin, 'other.bat'), batch);
    writeFileSync(join(bin, 'record.cjs'), `
        const fs = require('node:fs');
        const [output, ...args] = process.argv.slice(2);
        fs.writeFileSync(output + '.tmp', JSON.stringify(args));
        fs.renameSync(output + '.tmp', output);
    `);
    const output = join(scratch, 'argv.json');
    const literals = ['--reuse-window', '', '%PATH% ! ^ & (example)', 'a"b', 'trailing\\'];
    const ctx = await startTestHub({ dataDir: join(scratch, 'Hub data'), panel: {
        token: 'test-secret', editor: { command: 'code', args: [output, ...literals, '{file}'] },
    } });
    const open = () => fetch(ctx.base + '/api/configurations/worker/default/open', {
        method: 'POST', headers: { authorization: 'Bearer test-secret', 'content-type': 'application/json' },
        body: '{}',
    });
    const previousCwd = process.cwd();
    try {
        // An unrelated script in the calling workspace must not shadow VS Code on PATH.
        writeFileSync(join(scratch, 'code.cmd'), '@exit /b 1\r\n');
        process.chdir(scratch);
        for (const command of ['code', 'code.cmd', join(bin, 'code.cmd'), join(bin, 'other.bat')]) {
            ctx.config.panel.editor.command = command;
            assert.equal((await open()).status, 200, command);
            await until(() => existsSync(output), { timeout: 5000, label: command });
            assert.deepEqual(JSON.parse(readFileSync(output, 'utf8')),
                [...literals, join(ctx.config.dataDir, 'configs', 'worker', 'default.yaml')]);
            rmSync(output);
        }
        ctx.config.panel.editor.command = join(bin, 'missing.cmd');
        assert.equal((await open()).status, 503);
        ctx.config.panel.editor.command = 'code.cmd';
        for (const unsupported of ['two\nlines', 'x'.repeat(8192)]) {
            ctx.config.panel.editor.args = [unsupported, '{file}'];
            assert.equal((await open()).status, 503);
        }
    } finally {
        process.chdir(previousCwd);
        await ctx.hub.stop();
    }
});
