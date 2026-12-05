/** Recovery of real foreground processes across independent Hub CLI invocations. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { parseArguments } from '../../bin/simplex-hub.ts';
import { hubRoot, loadConfig } from '../../src/config.ts';
import { sessionDir } from '../../src/launch/config-render.ts';
import { managedRecordPath } from '../../src/launch/managed-sessions.ts';
import { ManagedLauncher } from '../../src/launch/managed-launcher.ts';
import { isSameProcess, readProcessStartTime } from '../../src/launch/supervisor.ts';
import { terminateWindowsProcess } from '../../src/launch/windows-process.ts';
import { api, e2eSkip, WORKER_BIN } from '../helpers/e2e.js';
import { connectWorker, until } from '../helpers/worker.js';
import { windowsJobProbe } from '../helpers/windows-job-probe.js';

/** An unused loopback port. */
function freePort() {
    return new Promise((resolve, reject) => {
        const server = createServer();
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const { port } = server.address();
            server.close(() => resolve(port));
        });
    });
}

/** Start a hub as a child process and wait until it answers. */
async function startHubProcess({ port, dataDir, backend, mockPort, toolsPort, launcher, nodeArgs = [], toolCommand, cli }) {
    mkdirSync(dataDir, { recursive: true });
    const configPath = join(dataDir, 'hub-test.json');
    writeFileSync(configPath, JSON.stringify({ launcher, worker: { persistence: { backend } },
        mock: { enabled: true, listen: '127.0.0.1:' + mockPort, toolCommand }, toolRequests: { port: toolsPort } }));
    const args = [
        cli || process.env.SIMPLEX_E2E_HUB_CLI || join(hubRoot, 'bin', 'simplex-hub.ts'),
        '--config', configPath,
        '--listen', `127.0.0.1:${port}`,
        '--data-dir', dataDir,
        '--worker-bin', WORKER_BIN,
        '--log-level', 'info',
    ];
    const { overrides, run } = parseArguments(args.slice(1));
    const { config } = loadConfig({ file: run.config, overrides });
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^SIMPLEX_.*_SCHEMA_DIR$/i.test(key)));
    const child = spawn(process.execPath, [...nodeArgs, ...args], { stdio: ['ignore', 'pipe', 'pipe'], env, windowsHide: true });
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { output += chunk; });
    const base = `http://127.0.0.1:${port}`;
    await until(async () => {
        try {
            const response = await fetch(`${base}/api/meta`);
            return response.ok;
        } catch {
            return false;
        }
    }, { timeout: 15000, label: 'hub to start' }).catch((error) => {
        throw new Error(`${error.message}\nhub output:\n${output}`);
    });
    return { child, base, config, output: () => output };
}

/** Wait for a hub started as a child to exit. */
function waitForExit(child, timeoutMs = 10000) {
    return Promise.race([
        new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal }))),
        new Promise((resolve) => {
            const timer = setTimeout(() => resolve(null), timeoutMs);
            timer.unref?.();
        }),
    ]);
}

/** One private deployment. Crash only its Hub; remember independently
 * verified fixture processes for cleanup even if an assertion fails. */
async function recoveryDeployment(t, backend, { launcher, nodeArgs, model = 'mock-text', toolCommand, initialCli } = {}) {
    const scratch = mkdtempSync(join(tmpdir(), 'simplex recovered job '));
    const dataDir = join(scratch, 'hub');
    const settings = { dataDir, backend, launcher, nodeArgs, toolCommand, port: await freePort(), mockPort: await freePort(), toolsPort: await freePort() };
    const registry = join(dataDir, 'hub.json');
    const allocation = managedRecordPath({ dataDir }, 'test');
    const route = '/api/sessions/test';
    const spec = { provider: 'mock', model, modalityAssistProvider: null };
    const identities = [];
    let hub;
    const boot = async cli => { hub = await startHubProcess({ ...settings, cli }); };
    const crash = async () => {
        if (!hub || hub.child.exitCode !== null || hub.child.signalCode !== null) return;
        const exited = waitForExit(hub.child);
        hub.child.kill('SIGKILL');
        assert.ok(await exited);
        hub = null;
    };
    const request = async (path, method = 'GET', body, status = 200) => {
        const result = await api(hub.base, path, { method, body });
        assert.equal(result.status, status, JSON.stringify(result.body));
        return result.body;
    };
    const snapshot = () => JSON.parse(readFileSync(registry, 'utf8'));
    const start = async (extraArgs = []) => {
        const result = await request(route + '/start', 'POST', { spec: { ...spec, extraArgs } });
        assert.ok(result.ok, result.error);
        const record = await until(() => {
            const p = snapshot().sessions.find(s => s.id === 'test').process;
            return p?.pid === result.pid && p.pid_start_time && p;
        }, { timeout: 15000, label: 'published process identity' });
        identities.push(record);
        await until(async () => (await request(route)).session.identity.state === 'live', { timeout: 15000 });
        return record;
    };
    t.after(async () => {
        await crash();
        if (existsSync(allocation)) {
            const saved = JSON.parse(readFileSync(allocation, 'utf8')).lifecycle?.process;
            if (saved && !identities.some(p => p.pid === saved.pid && p.pid_start_time === saved.pid_start_time)) identities.push(saved);
        }
        for (const p of identities) {
            if (p.windows_job) await terminateWindowsProcess(p.pid, p.pid_start_time, p.windows_job);
            else if (isSameProcess(p.pid, p.pid_start_time)) {
                process.kill(p.pid, 'SIGKILL');
                await until(() => !isSameProcess(p.pid, p.pid_start_time));
            }
        }
        rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    });
    await boot(initialCli);
    await request('/api/sessions', 'POST', { session: 'test', spec }, 201);
    return { registry, allocation, route, base: 'http://127.0.0.1:' + settings.port, panelUrl: 'ws://127.0.0.1:' + settings.port + '/panel/ws',
        snapshot, boot, crash, request, start };
}

/** One browser keeps the old prompt open. A second confirms it immediately
 * but its real HTTP request is held until a replacement worker has started. */
async function openOldConfirmations(t, d, lifecycleId) {
    const { chromium } = await import('@playwright/test');
    const browser = await chromium.launch(process.env.SIMPLEX_WINDOWS_BROWSER === 'chrome' ? { channel: 'chrome' } : {});
    const release = Promise.withResolvers();
    t.after(async () => { release.resolve(); await browser.close(); });
    const open = async () => {
        const page = await browser.newPage();
        await page.goto(d.base);
        await page.getByTestId('session-row').filter({ hasText: 'test' }).click();
        await page.getByRole('button', { name: 'More actions' }).click();
        await page.getByRole('menuitem', { name: 'Force kill', exact: true }).click();
        await page.getByText('Terminate the remaining processes?', { exact: true }).waitFor();
        return page;
    };
    const viewing = await open(), sending = await open();
    const captured = Promise.withResolvers();
    const endpoint = d.base + d.route + '/force-kill';
    await sending.route(endpoint, async route => {
        captured.resolve(route.request().postDataJSON());
        await release.promise;
        await route.continue();
    });
    await sending.getByTestId('session-confirm').getByRole('button', { name: 'Force kill' }).click();
    assert.deepEqual(await captured.promise, { lifecycle_id: lifecycleId });
    return async () => {
        await viewing.getByRole('button', { name: 'Stop', exact: true }).waitFor();
        await viewing.getByTestId('session-confirm').waitFor({ state: 'detached' });
        const response = sending.waitForResponse(endpoint);
        release.resolve();
        const rejected = await response;
        assert.equal(rejected.status(), 409);
        assert.equal((await rejected.json()).error, 'stale_lifecycle');
    };
}

describe('Hub crash recovery', { skip: e2eSkip }, () => {
    it('upgrades an untagged Linux SQLite snapshot and stops the same worker',
        { skip: process.platform !== 'linux', timeout: 60000 }, async t => {
            const previousCli = process.env.SIMPLEX_E2E_PREVIOUS_HUB_CLI;
            const d = await recoveryDeployment(t, 'sqlite', { initialCli: previousCli });
            const original = await d.start();
            const workerId = (await d.request(d.route)).session.identity.worker_id;
            await d.crash();
            const snapshot = d.snapshot(), journal = JSON.parse(readFileSync(d.allocation, 'utf8'));
            const row = snapshot.sessions.find(s => s.id === 'test');
            if (previousCli) {
                assert.equal(row.process.lifecycle_id, undefined);
                assert.equal(journal.lifecycle.process, undefined);
            } else {
                // Reproduce the previous Hub's two documents in ordinary CI.
                delete row.process.lifecycle_id;
                delete journal.lifecycle.process;
                writeFileSync(d.registry, JSON.stringify(snapshot));
                writeFileSync(d.allocation, JSON.stringify(journal));
            }
            assert.equal(row.lifecycle_id, journal.lifecycle.id);
            // A live PID and matching creation stamp alone do not bind a
            // foreground worker to this allocation, even with a valid snapshot.
            const unrelated = structuredClone(snapshot);
            Object.assign(unrelated.sessions.find(s => s.id === 'test').process,
                { pid: process.pid, pid_start_time: readProcessStartTime(process.pid) });
            writeFileSync(d.registry, JSON.stringify(unrelated));
            await d.boot();
            await until(async () => (await d.request(d.route)).session.connected, { timeout: 30000 });
            assert.equal((await d.request(d.route)).session.process, null);
            assert.equal(JSON.parse(readFileSync(d.allocation, 'utf8')).lifecycle.process, undefined);
            await d.crash();
            writeFileSync(d.registry, JSON.stringify(snapshot));
            await d.boot();
            const live = await until(async () => {
                const { session } = await d.request(d.route);
                return session.connected && session.identity.state === 'live' && session;
            }, { timeout: 30000 });
            assert.equal(live.identity.worker_id, workerId);
            assert.equal(live.process?.pid, original.pid);
            const binding = JSON.parse(readFileSync(d.allocation, 'utf8')).lifecycle.process;
            assert.equal(binding.pid_start_time, original.pid_start_time);
            assert.equal(binding.lifecycle_id, row.lifecycle_id);
            assert.equal((await d.request(d.route + '/stop', 'POST')).how, 'shutdown-signal');
            assert.equal(JSON.parse(readFileSync(d.allocation, 'utf8')).lifecycle.dispatch, 'completed');
            const next = await d.start();
            assert.notEqual(next.lifecycle_id, binding.lifecycle_id);
            assert.equal((await d.request(d.route + '/stop', 'POST')).ok, true);
            assert.equal((await d.request(d.route + '/snapshot')).backend, 'sqlite');
        });
    it('rejects old force-kill confirmations on REST and WebSocket while the replacement worker responds', async t => {
        const d = await recoveryDeployment(t, 'sqlite');
        const previous = await d.start();
        assert.equal((await d.request(d.route)).session.lifecycle_id, previous.lifecycle_id);
        assert.equal((await d.request(d.route + '/stop', 'POST')).how, 'shutdown-signal');
        const current = await d.start();
        const peer = await connectWorker(d.panelUrl);
        try {
            for (const [body, status, code] of [[{}, 400, 'invalid_lifecycle'],
                [{ lifecycle_id: previous.lifecycle_id }, 409, 'stale_lifecycle']]) {
                const denied = await d.request(d.route + '/force-kill', 'POST', body, status);
                assert.equal(denied.error, code);
                peer.send({ v: 1, type: 'worker', session: 'test', action: 'force-kill', ...body });
                const error = await peer.waitFor(m => m.type === 'error' && m.result?.code === code);
                assert.equal(error.error, 'worker_action_failed');
                assert.equal(error.result.code, code);
            }
            const live = (await d.request(d.route)).session;
            assert.ok(live.connected);
            assert.equal(live.lifecycle_id, current.lifecycle_id);
            assert.ok(isSameProcess(live.process.pid, current.pid_start_time));
            peer.send({ v: 1, type: 'worker', session: 'test', action: 'force-kill', lifecycle_id: live.lifecycle_id });
            assert.equal((await peer.waitFor(m => m.type === 'accepted' && m.action === 'force-kill')).result.ok, true);
        } finally { await peer.close(); }
    });
    it('adopts a live SQLite worker when the Hub dies before saving its new PID', { timeout: 60000 }, async t => {
        const preload = join(import.meta.dirname, '..', 'fixtures', 'interrupt-process-save.cjs');
        const d = await recoveryDeployment(t, 'sqlite', { nodeArgs: ['--require', preload] });
        const previous = await d.start();
        assert.equal((await d.request(d.route + '/stop', 'POST')).how, 'shutdown-signal');
        const marker = join(dirname(d.registry), 'interrupt-after-lifecycle');
        writeFileSync(marker, previous.lifecycle_id);
        await assert.rejects(d.request(d.route + '/start', 'POST', {}), /fetch failed|socket/i);
        assert.equal(existsSync(marker), false);
        const { lifecycle } = JSON.parse(readFileSync(d.allocation, 'utf8'));
        assert.equal(lifecycle.dispatch, 'pending');
        assert.notEqual(lifecycle.id, previous.lifecycle_id);
        assert.notEqual(d.snapshot().sessions.find(s => s.id === 'test').process?.pid, lifecycle.process.pid);
        await d.boot();
        const live = await until(async () => {
            const { session } = await d.request(d.route);
            return session.connected && session.identity.state === 'live' && session;
        }, { timeout: 30000 });
        assert.equal(live.process.pid, lifecycle.process.pid);
        assert.ok(isSameProcess(live.process.pid, lifecycle.process.pid_start_time));
        assert.equal((await d.request(d.route + '/force-kill', 'POST', { lifecycle_id: live.lifecycle_id })).ok, true);
        assert.equal(JSON.parse(readFileSync(d.allocation, 'utf8')).lifecycle.dispatch, 'completed');
    });
    it('keeps a concurrent snapshot from settling a newer SQLite dispatch', { timeout: 90000 }, async t => {
        const d = await recoveryDeployment(t, 'sqlite');
        const old = await d.start();
        assert.equal((await d.request(d.route + '/stop', 'POST')).how, 'shutdown-signal');
        const starting = d.start();
        await d.request('/api/sessions', 'POST', { session: 'concurrent' }, 201);
        const concurrent = d.snapshot().sessions.find(s => s.id === 'test');
        if (concurrent.process) assert.equal(concurrent.process.lifecycle_id, concurrent.lifecycle_id);
        const current = await starting;
        const workerId = (await d.request(d.route)).session.identity.worker_id;
        assert.notEqual(old.lifecycle_id, current.lifecycle_id);
        const mixed = d.snapshot();
        const row = mixed.sessions.find(s => s.id === 'test');
        assert.equal(row.lifecycle_id, current.lifecycle_id);
        row.process = { ...old, state: 'exited' };
        delete row.process.lifecycle_id; // 7e07aed could combine these fields on disk.
        const journal = JSON.parse(readFileSync(d.allocation, 'utf8'));
        assert.equal(journal.lifecycle.process.pid, current.pid);
        assert.equal(journal.lifecycle.process.pid_start_time, current.pid_start_time);
        const legacy = structuredClone(journal);
        delete legacy.lifecycle.process;
        for (const [saved, hasBinding] of [[legacy, false], [journal, true]]) {
            await d.crash();
            assert.ok(isSameProcess(current.pid, current.pid_start_time));
            writeFileSync(d.registry, JSON.stringify(mixed));
            writeFileSync(d.allocation, JSON.stringify(saved));
            await d.boot();
            const restored = await until(async () => {
                const { session } = await d.request(d.route);
                return session.connected && session.identity.state === 'live' && session;
            }, { timeout: 30000, label: 'same worker reconnects to replacement Hub' });
            assert.equal(restored.identity.worker_id, workerId);
            assert.equal(JSON.parse(readFileSync(d.allocation, 'utf8')).lifecycle.dispatch, 'pending');
            if (hasBinding) {
                assert.equal(restored.process.pid, current.pid);
                assert.equal(restored.process.state, 'running');
                assert.equal((await d.request(d.route + '/force-kill', 'POST', { lifecycle_id: restored.lifecycle_id })).ok, true);
                assert.equal(JSON.parse(readFileSync(d.allocation, 'utf8')).lifecycle.dispatch, 'completed');
            } else {
                assert.equal(restored.process, null);
                assert.equal((await d.request(d.route + '/start', 'POST', {}, 409)).ok, false);
                assert.equal((await d.request(d.route + '/force-kill', 'POST', { lifecycle_id: restored.lifecycle_id })).ok, false);
            }
        }
    });

    it('clears the child job without reporting the reconnected SQLite parent as stopped',
        { skip: process.platform !== 'win32', timeout: 120000 }, async t => {
            const probe = await windowsJobProbe(t);
            const d = await recoveryDeployment(t, 'sqlite', { model: 'mock-auto', toolCommand: probe.command,
                initialCli: process.env.SIMPLEX_E2E_PREVIOUS_HUB_CLI });
            const old = await d.start();
            const previousSnapshot = d.snapshot();
            assert.equal((await d.request(d.route + '/stop', 'POST')).how, 'shutdown-signal');
            const current = await d.start();
            const journal = JSON.parse(readFileSync(d.allocation, 'utf8'));
            assert.notEqual(old.windows_job, journal.lifecycle.id);
            const inspect = async record => (await new ManagedLauncher(record.launcher)
                .manage(record.reference, randomUUID(), { operation: 'inspect' })).result;
            const { effective_configuration: config } = await inspect(journal);
            assert.equal(config.persistence.backend, 'sqlite');
            const content = [{ type: 'text', modality: 'text', raw: 'family recovery' }];
            const panel = await connectWorker(d.panelUrl);
            t.after(() => panel.close());
            panel.send({ v: 1, type: 'subscribe', session: 'test' });
            await panel.waitFor(m => m.type === 'subscribed');
            const requestId = randomUUID();
            panel.send({ v: 1, type: 'input', session: 'test', request_id: requestId, content });
            const { envelope: parent } = await panel.waitFor(m => m.type === 'event' && m.envelope.event === 'run_started'
                && m.envelope.request_id === requestId, { timeout: 15000 });
            const call = async (route, args) => {
                const url = new URL(config.hub_remote_call.endpoint);
                url.pathname += '/subagent/' + route;
                const peer = await connectWorker(url.href);
                try {
                    peer.send({ type: 'tool_request', data: { session_id: 'test', worker_id: parent.worker_id,
                        run_id: parent.run_id, request_id: randomUUID(), arguments: args } });
                    const reply = (await peer.waitFor(m => m.type === 'tool_response', { timeout: 20000 })).data;
                    assert.equal(reply.status, 'succeeded', JSON.stringify(reply));
                    return reply.result;
                } finally { await peer.close(); }
            };
            const { subagent_id } = await call('clean-fork', {});
            const childRoute = '/api/sessions/' + subagent_id;
            const child = await until(async () => {
                const { session } = await d.request(childRoute);
                return session.subagent.lifecycle === 'ready' && session;
            }, { timeout: 15000 });
            const childPid = child.process.pid, childStamp = readProcessStartTime(childPid);
            assert.match(childStamp, /^\d+$/);
            t.after(() => terminateWindowsProcess(childPid, childStamp, child.lifecycle_id));
            const childAllocation = JSON.parse(readFileSync(managedRecordPath({ dataDir: dirname(d.registry) }, subagent_id), 'utf8'));
            await d.request(childRoute + '/subagent-policy', 'POST', { policy: 'approve' });
            await call('send', { subagent_id, operation: 'message', content });
            await probe.expectAlive();
            const { confirmation } = await panel.waitFor(m => m.type === 'confirmation' && m.open
                && m.confirmation.run_id === parent.run_id, { timeout: 15000 });
            panel.send({ v: 1, type: 'confirmation', session: 'test', confirmation_id: confirmation.confirmation_id,
                decision: 'denied', reason: 'Only the child needs a probe' });
            await panel.waitFor(m => m.type === 'event' && m.envelope.event === 'run_finished'
                && m.envelope.run_id === parent.run_id, { timeout: 15000 });
            await panel.close();

            // An interrupted hub.json replacement leaves the prior PID on disk.
            // Older allocation journals have no process binding for the new launch.
            await d.crash();
            writeFileSync(d.registry, JSON.stringify(previousSnapshot));
            delete journal.lifecycle.process;
            writeFileSync(d.allocation, JSON.stringify(journal));
            await d.boot();
            assert.ok(isSameProcess(current.pid, current.pid_start_time), 'parent survives Hub replacement');
            const live = await until(async () => {
                const { session } = await d.request(d.route);
                return session.connected && session.identity.state === 'live' && session;
            }, { timeout: 30000, label: 'unadopted parent reconnects' });
            assert.equal(live.lifecycle_id, journal.lifecycle.id);
            assert.equal(live.identity.worker_id, parent.worker_id);
            assert.equal(live.process, null);
            assert.equal(live.child_job_cleanup_pending, true);
            await probe.expectAlive();
            const outcome = await d.request(d.route + '/force-kill', 'POST', { lifecycle_id: live.lifecycle_id });
            await probe.expectClosed();
            assert.equal((await inspect(childAllocation)).status, 'removed');
            assert.equal(isSameProcess(childPid, childStamp), false);
            assert.ok(isSameProcess(current.pid, current.pid_start_time));
            const survivor = (await d.request(d.route)).session;
            assert.equal(survivor.connected, true);
            assert.equal(survivor.identity.state, 'live');
            assert.equal(survivor.identity.worker_id, parent.worker_id);
            assert.equal(survivor.lifecycle_id, live.lifecycle_id);
            assert.equal(survivor.process, null);
            assert.ok(!survivor.child_job_cleanup_pending);
            assert.equal(journal.lifecycle.dispatch, 'pending');
            assert.deepEqual(JSON.parse(readFileSync(d.allocation, 'utf8')).lifecycle, journal.lifecycle);
            assert.match((await d.request(d.route + '/start', 'POST', {}, 409)).error, /start is unconfirmed/);
            assert.equal(outcome.ok, false, JSON.stringify(outcome));
            assert.equal(outcome.forced, true);
            assert.equal(outcome.how, 'termination-unconfirmed');
            assert.match(outcome.error, /child jobs were cleared.*parent worker termination is unconfirmed/i);
        });

    for (const cleanup of ['force-kill', 'natural exit', 'browser confirmation']) it('recovers an exited root with a responding descendant: ' + cleanup,
        { skip: process.platform !== 'win32' || (cleanup === 'browser confirmation' && !process.env.SIMPLEX_WINDOWS_BROWSER),
            timeout: 90000 }, async t => {
            const server = createServer();
            server.listen(0, '127.0.0.1');
            await once(server, 'listening');
            const connected = once(server, 'connection');
            let leaf;
            t.after(() => { leaf?.destroy(); server.close(); });
            const fixture = join(import.meta.dirname, '..', 'fixtures', 'fake-worker.js');
            const d = await recoveryDeployment(t, 'json', { launcher: { kind: 'command',
                command: [process.execPath, fixture, '--config', '{config}', '--session', '{session}'] } });
            const root = await d.start(['--through-intermediary', '--child-port', String(server.address().port)]);
            [leaf] = await connected;
            leaf.on('error', error => assert.equal(error.code, 'ECONNRESET'));
            const echo = async () => {
                const reply = once(leaf, 'data');
                leaf.write('still responding');
                assert.equal((await reply)[0].toString(), 'still responding');
            };
            await until(() => readFileSync(root.log_path, 'utf8').includes('intermediary exited 0'));
            assert.equal((await d.request(d.route + '/stop', 'POST')).how, 'shutdown-signal');
            const retired = d.snapshot();
            const entry = retired.sessions.find(s => s.id === 'test');
            assert.equal(entry.process.state, 'exited');
            assert.equal(entry.process.windows_job, root.windows_job);
            await d.crash();
            delete entry.process.lifecycle_id; // Upgrade a genuine job from the previous snapshot format.
            writeFileSync(d.registry, JSON.stringify(retired));
            await d.boot();
            const recovered = (await d.request(d.route)).session.process;
            assert.equal(recovered.state, 'exited');
            assert.equal(recovered.process_group_cleanup_pending, true);
            assert.equal(recovered.pid, root.pid);
            assert.match((await d.request(d.route + '/start', 'POST', {}, 409)).error, /Windows job/);
            assert.equal((await d.request(d.route, 'DELETE', undefined, 409)).error, 'session_busy');
            assert.equal(d.snapshot().sessions.find(s => s.id === 'test').process.windows_job, root.windows_job);
            await echo();
            const verifyBrowser = cleanup === 'browser confirmation' ? await openOldConfirmations(t, d, root.lifecycle_id) : null;
            if (cleanup === 'force-kill') {
                const killed = await d.request(d.route + '/force-kill', 'POST', { lifecycle_id: root.lifecycle_id });
                assert.deepEqual(killed, { ok: true, forced: true, how: 'windows-process-tree' });
                await until(() => leaf.destroyed);
            } else leaf.end();
            await until(async () => !(await d.request(d.route)).session.process?.process_group_cleanup_pending,
                { timeout: 15000, label: 'verified job drain published to panel' });
            const next = await d.start();
            assert.notEqual(next.lifecycle_id, root.lifecycle_id);
            if (verifyBrowser) await verifyBrowser();
            const stale = await d.request(d.route + '/force-kill', 'POST', { lifecycle_id: root.lifecycle_id }, 409);
            assert.equal(stale.error, 'stale_lifecycle');
            assert.equal((await d.request(d.route + '/force-kill', 'POST', {}, 400)).error, 'invalid_lifecycle');
            assert.ok(isSameProcess(next.pid, next.pid_start_time));
            assert.equal((await d.request(d.route)).session.lifecycle_id, next.lifecycle_id);
            assert.equal((await d.request(d.route + '/stop', 'POST')).how, 'shutdown-signal');
            await d.request(d.route, 'DELETE');
        });
    for (const backend of ['sqlite', 'json']) it('adopts a worker that outlives a crashed hub with ' + backend,
        { timeout: 180000 }, async () => {
        const port = await freePort();
        const scratch = mkdtempSync(join(tmpdir(), 'simplex-hub-orphan-'));
        const dataDir = join(scratch, 'hub');
        // The surviving worker retains all three endpoints across Hub replacement.
        const settings = { port, dataDir, backend, mockPort: await freePort(), toolsPort: await freePort() };
        const first = await startHubProcess(settings);
        let second = null;
        let panel, original;
        try {
            await api(first.base, '/api/sessions', {
                method: 'POST',
                body: { session: 'orphan', spec: { provider: 'mock', model: 'mock-text', modalityAssistProvider: null } },
            });
            const started = await api(first.base, '/api/sessions/orphan/start', { method: 'POST' });
            assert.equal(started.body.ok, true, started.body.error);
            const workerPid = started.body.pid;

            const workerId = await until(async () => {
                const described = await api(first.base, '/api/sessions/orphan');
                const { connected, identity } = described.body.session;
                return connected && identity.state === 'live' && identity.worker_id;
            }, { timeout: 60000, label: 'the first hub to see the worker' });
            // Adoption is only possible when the process record reached disk.
            const storedProcess = () => {
                const path = join(dataDir, 'hub.json');
                return existsSync(path) && JSON.parse(readFileSync(path, 'utf8')).sessions[0]?.process;
            };
            original = await until(() => {
                const p = storedProcess();
                return p?.pid === workerPid && p.pid_start_time && p;
            }, { timeout: 10000, label: 'persisted worker identity' });

            // Simulate a hub crash: the process dies without stopping anything.
            first.child.kill('SIGKILL');
            assert.ok(await waitForExit(first.child));

            // The replacement Hub may take time to start. Exercise several
            // reconnect attempts with the original log pipe readers gone.
            await new Promise(resolve => setTimeout(resolve, 2500));
            assert.ok(isSameProcess(workerPid, original.pid_start_time));
            second = await startHubProcess(settings);
            const adopted = await until(async () => {
                const described = await api(second.base, '/api/sessions/orphan');
                const session = described.body.session;
                return session.process?.state === 'running' && session.connected && session.identity.state === 'live' && session;
            }, { timeout: 30000, label: 'the second hub to adopt the worker' });
            assert.equal(adopted.process.pid, workerPid);
            assert.equal(adopted.identity.worker_id, workerId);
            panel = await connectWorker(second.base.replace('http:', 'ws:') + '/panel/ws');
            panel.send({ v: 1, type: 'subscribe', session: 'orphan' });
            await panel.waitFor(m => m.type === 'subscribed');
            panel.send({ v: 1, type: 'input', session: 'orphan', request_id: 'after-crash',
                content: [{ type: 'text', modality: 'text', raw: 'after-crash' }] });
            const { envelope } = await panel.waitFor(m => m.type === 'event' && m.envelope.event === 'run_finished'
                && m.envelope.request_id === 'after-crash', { timeout: 20000 });
            assert.equal(envelope.worker_id, workerId);
            assert.equal(envelope.data.status, 'completed');
            if (backend === 'sqlite') {
                const snapshot = await api(second.base, '/api/sessions/orphan/snapshot');
                assert.equal(snapshot.body.backend, 'sqlite');
                assert.equal(snapshot.body.state.meta.session_id, 'orphan');
            }

            const stopped = await api(second.base, '/api/sessions/orphan/stop', { method: 'POST' });
            assert.equal(stopped.body.ok, true, JSON.stringify(stopped.body));
            assert.equal(stopped.body.how, 'shutdown-signal');
        } catch (error) {
            const workerLog = join(sessionDir(first.config, 'orphan'), 'logs', 'worker.log');
            const logs = existsSync(workerLog) ? readFileSync(workerLog, 'utf8').slice(-8192) : '(no worker log)';
            throw new Error(
                `${error.message}\nfirst hub:\n${first.output()}\n`
                + `second hub:\n${second?.output() ?? '(not started)'}\nworker log:\n${logs}`,
                { cause: error });
        } finally {
            await panel?.close();
            second?.child.kill('SIGTERM');
            if (second) await waitForExit(second.child);
            if (first.child.exitCode === null && first.child.signalCode === null) {
                first.child.kill('SIGKILL');
                await waitForExit(first.child);
            }
            if (original && isSameProcess(original.pid, original.pid_start_time)) {
                process.kill(original.pid, 'SIGKILL');
                await until(() => !isSameProcess(original.pid, original.pid_start_time));
            }
            rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        }
    });
});
