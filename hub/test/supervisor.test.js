/**
 * @file worker process supervision, driven by a stand-in worker process.
 *
 * The fixture connects back over a real WebSocket using the configuration the
 * hub generated, which is what makes these tests meaningful: they cover the
 * whole path from a session spec to a running, reachable worker, including the
 * protocol-first stop and the escalation that follows a worker that refuses to
 * leave.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:net';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { parse, stringify } from 'yaml';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { after, describe, it } from 'node:test';
import { PROCESS_STATE, isSameProcess, matchesLinuxWorkerCommand, processIdentity, readProcessStartTime } from '../src/launch/supervisor.ts';
import { windowsJobStatus } from '../src/launch/windows-process.ts';
import { windowsPowerShell } from '../src/windows-shell.ts';
import { sessionDir, workerConfigPath } from '../src/launch/config-render.ts';
import { bindManagedSession, defaultLocalManagement, managedRecordPath } from '../src/launch/managed-sessions.ts';
import { until } from './helpers/worker.js';
import { startTestHub } from './helpers/hub.js';

const FIXTURE = join(import.meta.dirname, 'fixtures', 'fake-worker.js');

/** Hub configuration that spawns the fixture instead of the C++ worker. */
function supervisorOverrides(extra = {}) {
    return {
        worker: {
            bin: FIXTURE,
            stopTimeoutMs: 100,
            sigtermGraceMs: 200,
            sigkillGraceMs: 1000,
            ...extra,
        },
        // Windows starts executable images directly. Use Node to run the JS
        // fixture; tests of direct-executable startup select that path below.
        ...(process.platform === 'win32' ? { launcher: { kind: 'command',
            command: [process.execPath, FIXTURE, '--config', '{config}', '--session', '{session}'] } } : {}),
    };
}

/** Memory capture does not fence asynchronous file creation or disk writes. */
async function waitForWorkerLog(path, fragments) {
    return until(async () => {
        let content;
        try {
            content = await readFile(path, 'utf8');
        } catch (error) {
            if (error.code === 'ENOENT') return false;
            throw error;
        }
        return fragments.every(fragment => content.includes(fragment)) ? content : false;
    }, { label: `worker log contents at ${path}`, timeout: 5000 });
}

describe('worker supervisor', () => {
    const hubs = [];

    /** Start a hub plus a session, and remember the hub for cleanup. */
    async function setup(overrides = supervisorOverrides(), spec = {}) {
        const ctx = await startTestHub(overrides);
        hubs.push(ctx);
        const session = ctx.hub.registry.create(`sup-${hubs.length}-${Math.floor(Math.random() * 1e6)}`);
        session.spec = spec;
        return { ctx, session };
    }

    after(async () => {
        for (const ctx of hubs) await ctx.hub.stop();
    });

    it('starts a worker that connects back with the generated configuration', async () => {
        const { ctx, session } = await setup();
        const started = await ctx.hub.supervisor.start(session);
        assert.equal(started.ok, true, started.error);
        assert.ok(Number.isInteger(started.pid) && started.pid > 0);
        assert.equal(session.process.state, PROCESS_STATE.running);
        assert.equal(session.process.pid, started.pid);
        assert.equal(typeof session.process.pidStartTime, 'string');

        const configPath = workerConfigPath(ctx.config, session.id);
        assert.ok(existsSync(configPath));
        const written = parse(readFileSync(configPath, 'utf8'));
        assert.equal(written.client.endpoint, ctx.hub.supervisor.endpointsFor(session.id, session.token).events);
        assert.match(written.client.endpoint, new RegExp(`token=${session.token}`));
        assert.equal(written.driver_model, 'deepseek');
        assert.equal(written.persistence.directory, join(ctx.config.dataDir, 'sessions', session.id));

        // The fixture reports `ready` and answers the hub's status request, so
        // the session must end up with a live identity.
        await until(() => session.identity.state === 'live', { label: 'live worker identity', timeout: 5000 });
        assert.match(session.identity.workerId, /^fixture-/);
        // The fixture answers the hub's status request; wait for that reply
        // instead of assuming it landed with the identity.
        await until(() => session.latest.status !== null, { label: 'status event', timeout: 5000 });
        assert.equal(session.latest.status.data.active, false);
    });

    it('refuses a custom prompt missing beside the worker and names both remedies', async () => {
        const { ctx, session } = await setup({ ...supervisorOverrides({
            systemPromptFile: 'prompts/absent-custom.yaml',
        }), launcher: { kind: 'simplex-worker' } });
        const started = await ctx.hub.supervisor.start(session);
        assert.equal(started.ok, false, started.error);
        assert.match(started.error, /prompts\/absent-custom\.yaml/);
        assert.match(started.error, /remove worker\.system_prompt_file/);
        assert.match(started.error, /prompts\/default\.yaml/);
        assert.match(started.error, /fixtures/);
    });

    it('captures worker output in memory and on disk', async () => {
        const { ctx, session } = await setup();
        const logPath = join(sessionDir(ctx.config, session.id), 'logs', 'worker.log');
        const fragments = [`session=${session.id}`, 'fixture: connected', 'stderr line'];
        const original = fs.createWriteStream;
        let releaseOpen;
        // Hold only this log's open callback, making the memory-before-file
        // ordering deterministic without sleeping or slowing live routing.
        fs.createWriteStream = (path, options) => {
            if (path !== logPath) return original(path, options);
            return original(path, { ...options, fs: {
                open(path, flags, mode, callback) {
                    releaseOpen = () => fs.open(path, flags, mode, callback);
                },
                write: fs.write,
                writev: fs.writev,
                close: fs.close,
            } });
        };
        syncBuiltinESMExports();
        try {
            const started = await ctx.hub.supervisor.start(session);
            assert.equal(started.ok, true, started.error);
            await until(() => fragments.every(fragment => ctx.hub.supervisor.logs(session)
                .some(line => line.includes(fragment))), { label: 'worker log lines', timeout: 5000 });
            assert.equal(typeof releaseOpen, 'function');
            assert.equal(existsSync(logPath), false, 'memory logs arrive before the held disk open');
            const diskContents = waitForWorkerLog(logPath, fragments);
            releaseOpen();
            releaseOpen = null;
            const disk = await diskContents;
            for (const fragment of fragments) assert.ok(disk.includes(fragment));
        } finally {
            releaseOpen?.();
            fs.createWriteStream = original;
            syncBuiltinESMExports();
        }
    });

    it('preserves interleaved UTF-8 bytes and both EOF fragments from a real child', async () => {
        const { ctx, session } = await setup();
        await ctx.hub.supervisor.start(session);
        await until(() => session.latest.status !== null);
        const probe = (stage) => session.connection.send({
            type: 'signal', data: { operation: 'log_probe', stage },
        });
        probe('prefix');
        await until(() => ctx.hub.supervisor.logs(session).includes('fixture: independent stderr'));
        // The second stdout fragment is sent only after stderr was captured.
        probe('finish');
        await until(() => session.process.state === PROCESS_STATE.exited);
        await until(() => ctx.hub.supervisor.logs(session).includes('fixture: stderr EOF'));
        const lines = ctx.hub.supervisor.logs(session);
        assert.ok(lines.includes('中'));
        assert.ok(lines.includes('fixture: stdout EOF�'));
        assert.equal(lines.some((line) => line.includes('�fixture: independent stderr')), false);
        const logPath = join(sessionDir(ctx.config, session.id), 'logs', 'worker.log');
        await waitForWorkerLog(logPath, ['fixture: stdout EOF�\n', 'fixture: stderr EOF\n']);
    });

    it('bounds a real child partial line while status routing remains responsive', async () => {
        const { ctx, session } = await setup();
        await ctx.hub.supervisor.start(session);
        await until(() => session.latest.status !== null);
        session.connection.send({ type: 'signal', data: { operation: 'log_probe', stage: 'long' } });
        await until(() => session.process.outputSplitters[0].truncatedBytes >= 192 * 1024);
        assert.equal(session.process.outputSplitters[0].pendingBytes, 64 * 1024);
        const previousStatus = session.latest.status;
        session.connection.send({ type: 'signal', data: { operation: 'status' } });
        await until(() => session.latest.status !== previousStatus);
        await ctx.hub.supervisor.stop(session);
        await until(() => ctx.hub.supervisor.logs(session).some((line) => line.includes('[hub: truncated')));
        assert.ok(session.process.describe().log_truncated_bytes >= 192 * 1024);
    });

    for (const budget of [64, 64 * 1024]) {
        it(`retains a useful real-child preview within a ${budget}-byte log ring`, async () => {
            const { ctx, session } = await setup({ ...supervisorOverrides(), limits: { logRingBytes: budget } });
            await ctx.hub.supervisor.start(session);
            await until(() => session.latest.status !== null);
            const logPath = join(sessionDir(ctx.config, session.id), 'logs', 'worker.log');
            await waitForWorkerLog(logPath, ['fixture: stderr line', 'fixture: connected']);
            const source = 'ring-prefix: ' + '中'.repeat(32768);
            const probe = () => session.connection.send({ type: 'signal',
                data: { operation: 'log_probe', stage: 'ring' } });
            probe();
            await until(() => ctx.hub.supervisor.logs(session).some(line => line.startsWith('ring-prefix: ')));
            const preview = ctx.hub.supervisor.logs(session).findLast(line => line.startsWith('ring-prefix: '));
            const match = preview.match(/^(.*) \[hub: truncated (\d+) UTF-8 bytes\]$/s);
            assert.ok(match);
            assert.ok(Buffer.byteLength(preview) <= budget);
            assert.ok(session.process.logs.bytes <= budget);
            assert.doesNotMatch(match[1], /\uFFFD/);
            const omitted = Buffer.byteLength(source) - Buffer.byteLength(match[1]);
            assert.equal(Number(match[2]), omitted);
            const before = session.process.describe().log_truncated_bytes;
            assert.ok(before >= omitted);
            const dropped = session.process.logs.dropped;
            probe();
            await until(() => session.process.describe().log_truncated_bytes >= before + omitted);
            assert.ok(session.process.logs.size > 0);
            assert.ok(session.process.logs.bytes <= budget);
            assert.ok(session.process.logs.dropped > dropped);
            const previousStatus = session.latest.status;
            session.connection.send({ type: 'signal', data: { operation: 'status' } });
            await until(() => session.latest.status !== previousStatus);
            const disk = await waitForWorkerLog(logPath, ['ring-prefix: ']);
            const diskLine = disk.split('\n').find(line => line.startsWith('ring-prefix: '));
            assert.ok(Buffer.byteLength(diskLine) > Buffer.byteLength(preview), 'ring clipping does not shrink the disk copy');
            const stopped = await ctx.hub.supervisor.stop(session);
            assert.equal(stopped.ok, true);
        });
    }

    it('keeps worker control and live events usable after both optional log files fail', async () => {
        const { ctx, session } = await setup();
        const directory = sessionDir(ctx.config, session.id);
        // Directories at the expected file paths force portable async open errors.
        mkdirSync(join(directory, 'logs', 'worker.log'), { recursive: true });
        mkdirSync(join(directory, 'events.jsonl'), { recursive: true });
        const started = await ctx.hub.supervisor.start(session);
        assert.equal(started.ok, true, started.error);
        await until(() => session.latest.status !== null);
        const transcript = ctx.hub.transcripts.get(session.id);
        await until(() => session.process.logStream.failed && transcript.writer.failed);
        const previousStatus = session.latest.status;
        session.connection.send({ type: 'signal', data: { operation: 'status' } });
        await until(() => session.latest.status !== previousStatus);
        assert.ok(transcript.toArray().some((item) => item.event === 'status'));
        assert.equal(session.process.describe().file_log_failed, true);
        assert.ok(ctx.hub.supervisor.logs(session).some((line) => line.includes('fixture: connected')));
        assert.ok(transcript.writer.droppedRecords > 0);
        const stopped = await ctx.hub.supervisor.stop(session);
        assert.equal(stopped.ok, true);
    });

    it('stops a worker with the protocol before signalling it', async () => {
        const { ctx, session } = await setup();
        await ctx.hub.supervisor.start(session);
        await until(() => session.connected, { label: 'worker connection' });
        const stopped = await ctx.hub.supervisor.stop(session);
        assert.deepEqual(stopped, { ok: true, how: 'shutdown-signal', forced: false });
        assert.equal(session.process.state, PROCESS_STATE.exited);
        assert.equal(session.process.exitCode, 0);
        assert.equal(ctx.hub.supervisor.logs(session).some(
            (line) => line.includes('fixture: shutdown signal')), true);
    });

    it('refuses to start a second worker for a running session', async () => {
        const { ctx, session } = await setup();
        await ctx.hub.supervisor.start(session);
        const second = await ctx.hub.supervisor.start(session);
        assert.equal(second.ok, false);
        assert.match(second.error, /already running/);
    });

    it('restarts with a new process after the previous one exits', async () => {
        const { ctx, session } = await setup();
        const first = await ctx.hub.supervisor.start(session);
        await until(() => session.connected, { label: 'first worker connection' });
        const restarted = await ctx.hub.supervisor.restart(session);
        assert.equal(restarted.ok, true, restarted.error);
        assert.equal(restarted.stop, 'shutdown-signal');
        assert.notEqual(restarted.pid, first.pid);
        assert.equal(session.process.state, PROCESS_STATE.running);
        await until(() => session.connected, { label: 'second worker connection' });
    });

    it('restarts with operator-edited YAML and refreshed session credentials', async () => {
        const { ctx, session } = await setup();
        const first = await ctx.hub.supervisor.start(session);
        assert.equal(first.ok, true, first.error);
        await until(() => session.connected);
        await ctx.hub.supervisor.stop(session);
        await until(() => !session.connected);
        const path = workerConfigPath(ctx.config, session.id);
        const saved = parse(readFileSync(path, 'utf8'));
        saved.worker.max_exchanges = 77;
        saved.client.endpoint = 'ws://127.0.0.1:1/stale';
        writeFileSync(path, '# Keep this operator comment\n' + stringify(saved));
        session.token = 'replacement-token';
        const second = await ctx.hub.supervisor.start(session);
        assert.equal(second.ok, true, second.error);
        await until(() => session.connected);
        const current = parse(readFileSync(path, 'utf8'));
        assert.equal(current.worker.max_exchanges, 77);
        assert.match(current.client.endpoint, /replacement-token/);
        assert.match(readFileSync(path, 'utf8'), /Keep this operator comment/);
    });

    it('escalates after the protocol deadline for a worker that refuses to leave', async () => {
        const overrides = supervisorOverrides();
        const ctx = await startTestHub(overrides);
        hubs.push(ctx);
        const session = ctx.hub.registry.create('sup-hung');
        const started = await ctx.hub.supervisor.start(session, { extraArgs: ['--hang', '--ignore-shutdown'] });
        assert.equal(started.ok, true, started.error);
        // start() returns after spawn, before the fixture has installed its
        // SIGTERM handler. Its event connection proves startup is complete.
        await until(() => session.connected, { label: 'hung worker connection' });
        const stopped = await ctx.hub.supervisor.stop(session);
        assert.equal(stopped.ok, true);
        assert.equal(stopped.forced, true);
        // The fixture ignores SIGTERM, so only SIGKILL can end it; with the
        // process-group option off the signal still goes to the process alone.
        assert.equal(stopped.how, process.platform === 'win32' ? 'windows-terminate' : 'sigkill');
        assert.equal(session.process.state, PROCESS_STATE.exited);
    });

    it('requires evidence for the current launch when force-kill has no process record', async t => {
        const { ctx, session } = await setup();
        session.lifecycleId = 'current';
        const stop = () => ctx.hub.supervisor.forceKillProcess(session);
        const journal = bindManagedSession(ctx.config, session.id, defaultLocalManagement(ctx.config, {}), '{}');
        const path = managedRecordPath(ctx.config, session.id);
        t.after(() => { session.connection = null; fs.rmSync(path, { force: true }); });
        const publish = (id, dispatch) => writeFileSync(path, JSON.stringify({
            ...journal, lifecycle: { id, revision: 1, dispatch },
        }));
        for (const [id, dispatch] of [['current', 'pending'], ['current', undefined], ['previous', 'completed']]) {
            publish(id, dispatch);
            const result = await stop();
            assert.equal(result.ok, false);
            assert.equal(result.how, 'termination-unconfirmed');
            assert.equal(result.forced, false);
        }
        publish('current', 'prepared');
        assert.deepEqual(await stop(), { ok: true, how: 'managed-not-dispatched', forced: false });
        publish('current', 'completed');
        assert.deepEqual(await stop(), { ok: true, how: 'already-exited', forced: false });
        session.connection = { isOpen: true };
        assert.equal((await stop()).ok, false);
    });

    it('force-kills a stuck worker and its descendant', async t => {
        const overrides = supervisorOverrides();
        const ctx = await startTestHub(overrides);
        hubs.push(ctx);
        const session = ctx.hub.registry.create('sup-force');
        // Only the descendant owns this connection. EOF observes termination
        // even in a container whose init has not reaped the zombie yet.
        let descendant;
        const server = createServer(socket => {
            descendant = socket;
            socket.on('error', error => assert.equal(error.code, 'ECONNRESET'));
            socket.resume();
        });
        t.after(() => { descendant?.destroy(); server.close(); });
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
        const start = await ctx.hub.supervisor.start(session, {
            extraArgs: ['--hang', '--ignore-shutdown', '--child-port', String(server.address().port),
                ...(process.platform === 'win32' ? ['--through-intermediary'] : [])] });
        assert.ok(start.ok, start.error);
        await until(() => descendant, { label: 'fixture descendant connection', timeout: 5000 });
        if (process.platform === 'win32') {
            const record = session.process;
            await waitForWorkerLog(record.logPath, ['fixture: intermediary exited 0']);
            const echoed = once(descendant, 'data');
            descendant.write('still alive');
            assert.equal((await echoed)[0].toString(), 'still alive');
            const stamp = record.pidStartTime;
            record.pidStartTime = '1'; // Simulate a stale persisted incarnation.
            try {
                assert.equal((await ctx.hub.supervisor.forceKill(session, session.lifecycleId)).ok, false);
                assert.equal(record.processGroupKilled, false);
                assert.equal(record.child.exitCode, null);
            } finally { record.pidStartTime = stamp; }
        }
        const killed = await ctx.hub.supervisor.forceKill(session, session.lifecycleId);
        assert.equal(killed.ok, true);
        assert.equal(killed.how, process.platform === 'win32' ? 'windows-process-tree' : 'sigkill-process-group');
        assert.equal(session.process.processGroupKilled, true);
        await until(() => descendant.destroyed, { label: 'fixture descendant exit' });
    });

    it('can terminate only the Windows root, then drain its surviving job', { skip: process.platform !== 'win32' }, async t => {
        const ctx = await startTestHub(supervisorOverrides());
        hubs.push(ctx);
        const session = ctx.hub.registry.create('sup-single');
        const server = createServer();
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
        const connected = once(server, 'connection');
        t.after(() => server.close());
        const started = await ctx.hub.supervisor.start(session, { extraArgs: ['--through-intermediary',
            '--child-port', String(server.address().port)] });
        assert.ok(started.ok, started.error);
        const [leaf] = await connected;
        leaf.on('error', error => assert.equal(error.code, 'ECONNRESET'));
        t.after(() => leaf.destroy());
        await waitForWorkerLog(session.process.logPath, ['fixture: intermediary exited 0']);
        assert.equal((await ctx.hub.supervisor.forceKill(session, session.lifecycleId, { processGroup: false })).how, 'windows-terminate');
        const reply = once(leaf, 'data');
        leaf.write('root exited');
        assert.equal((await reply)[0].toString(), 'root exited');
        assert.equal(session.process.processGroupKilled, false);
        const { pid, pidStartTime, windowsJob } = session.process;
        const probe = `$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Add-Type -Name JobProbe -Namespace Test -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("kernel32.dll", CharSet=System.Runtime.InteropServices.CharSet.Unicode)]
public static extern Microsoft.Win32.SafeHandles.SafeFileHandle OpenJobObject(uint access, bool inherit, string name);
'@
$job = [Test.JobProbe]::OpenJobObject(4, $false, ('Global\\Simplex-Hub-' + $env:SIMPLEX_TEST_JOB))
try { if ($job.IsInvalid) { exit 1 } } finally { $job.Dispose() }`;
        execFileSync(windowsPowerShell(), ['-NoProfile', '-NonInteractive', '-EncodedCommand',
            Buffer.from(probe, 'utf16le').toString('base64')], { env: { ...process.env, SIMPLEX_TEST_JOB: windowsJob }, windowsHide: true });
        assert.equal(await windowsJobStatus(pid, pidStartTime, windowsJob), 'retained');
        // Both name lookups were in the root's own logon session. Another
        // handle pinning that PID cannot keep an unrelated missing job alive.
        assert.equal(await windowsJobStatus(pid, pidStartTime, randomUUID()), 'absent');
        const killed = await ctx.hub.supervisor.forceKill(session, session.lifecycleId);
        assert.deepEqual(killed, { ok: true, how: 'windows-process-tree', forced: true });
        assert.equal(session.process.processGroupKilled, true);
        await until(() => leaf.destroyed, { label: 'job drained after root exit' });
    });

    it('keeps a missing legacy Windows job unconfirmed in a different logon session',
        { skip: process.platform !== 'win32' }, async t => {
            // Read-only lookup. A live incarnation in another logon session
            // can own a Local name that neither lookup in this session sees.
            const script = `$session = [Diagnostics.Process]::GetCurrentProcess().SessionId
foreach ($p in (Get-Process)) {
    if ($p.Id -le 4 -or $p.SessionId -eq $session) { continue }
    try {
        if ($p.StartTime) { Write-Output "$($p.Id) $($p.StartTime.ToFileTimeUtc())"; break }
    } catch { }
}`;
            const result = execFileSync(windowsPowerShell(), ['-NoProfile', '-NonInteractive', '-Command', script],
                { encoding: 'utf8', windowsHide: true }).trim();
            if (!result) return t.skip('no inspectable process in another Windows logon session');
            const [pid, stamp] = result.split(' ');
            assert.equal(await windowsJobStatus(Number(pid), stamp, randomUUID()), 'unknown');
        });

    it('records an unexpected exit and starts a responsive replacement', async () => {
        const { ctx, session } = await setup();
        assert.equal((await ctx.hub.supervisor.start(session)).ok, true);
        await until(() => session.connected);
        const previous = session.process;
        session.connection.send({ type: 'signal', data: { operation: 'exit_fixture' } });
        await until(() => previous.state === PROCESS_STATE.failed && !session.connected);
        assert.equal(previous.exitCode, 23);
        assert.equal((await ctx.hub.supervisor.start(session)).ok, true);
        await until(() => session.connected);
        assert.notEqual(session.process, previous);
        assert.equal((await ctx.hub.supervisor.stop(session)).how, 'shutdown-signal');
    });

    it('stops an adopted local process only with its recorded incarnation', async () => {
        const { ctx, session } = await setup();
        const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore', windowsHide: true });
        const exited = new Promise(resolve => child.once('exit', resolve));
        try {
            assert.equal(ctx.hub.supervisor.adopt(session, { pid: child.pid, pid_start_time: '1' }), false);
            const stamp = readProcessStartTime(child.pid);
            assert.ok(stamp);
            assert.equal(ctx.hub.supervisor.adopt(session, { pid: child.pid, pid_start_time: stamp }), true);
            const stopped = await ctx.hub.supervisor.forceKill(session, session.lifecycleId, { processGroup: false });
            assert.ok(stopped.ok && stopped.forced, JSON.stringify(stopped));
            assert.equal(session.process.state, PROCESS_STATE.exited);
        } finally { child.kill('SIGKILL'); await exited; }
    });

    it('reports an invalid session spec without spawning anything', async () => {
        const { ctx, session } = await setup(supervisorOverrides(), {});
        const result = await ctx.hub.supervisor.start(session, { provider: 'nope' });
        assert.equal(result.ok, false);
        assert.match(result.error, /unknown provider profile/);
        // Nothing was rendered and nothing was spawned.
        assert.equal(session.process, null);
    });

    it('reports a spawn failure instead of pretending the worker started', async () => {
        const { ctx, session } = await setup({ ...supervisorOverrides({ bin: '/nonexistent/simplex_worker' }),
            launcher: { kind: 'simplex-worker' } });
        const result = await ctx.hub.supervisor.start(session);
        assert.equal(result.ok, false);
        assert.match(result.error, /cannot spawn/);
        assert.equal(session.process.state, PROCESS_STATE.failed);
        assert.match(session.process.error, /ENOENT/);
    });

    it('applies the session PATH and relative Node preload only to the Windows worker', { skip: process.platform !== 'win32' }, async t => {
        const cwd = fs.mkdtempSync(join(tmpdir(), 'simplex worker env '));
        t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
        const bin = join(cwd, 'worker bin');
        mkdirSync(bin);
        const executable = join(bin, 'session-worker.exe');
        fs.copyFileSync(process.execPath, executable, fs.constants.COPYFILE_FICLONE);
        writeFileSync(join(cwd, 'worker-settings.cjs'), `
            require('node:fs').writeFileSync('observed.json', JSON.stringify({
                pid: process.pid, value: process.env.WORKER_VALUE, empty: process.env.EMPTY_VALUE
            }));`);
        const { ctx, session } = await setup({ launcher: { kind: 'command', cwd,
            command: ['session-worker', FIXTURE, '--config', '{config}', '--session', '{session}'] } },
        { env: { Path: bin, NODE_OPTIONS: '--require ./worker-settings.cjs', WORKER_VALUE: '猫=a b', EMPTY_VALUE: '' } });
        const started = await ctx.hub.supervisor.start(session);
        assert.equal(started.ok, true, started.error);
        try {
            await until(() => session.identity.state === 'live', { timeout: 15000, label: 'worker with relative preload' });
            assert.deepEqual(JSON.parse(readFileSync(join(cwd, 'observed.json'), 'utf8')),
                { pid: started.pid, value: '猫=a b', empty: '' });
        } finally { await ctx.hub.supervisor.stop(session); }
    });

    it('starts a bare executable found only in a Windows cwd containing a semicolon', { skip: process.platform !== 'win32' }, async t => {
        const cwd = fs.mkdtempSync(join(tmpdir(), 'simplex work;archive '));
        t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
        fs.copyFileSync(join(process.env.SystemRoot, 'System32', 'cmd.exe'), join(cwd, 'cwd-only.exe'));
        const { ctx, session } = await setup({ launcher: { kind: 'command', cwd,
            command: ['cwd-only', '/d', '/c', 'echo cwd-selected'] } }, { env: { PATH: join(cwd, 'unused') } });
        const response = await fetch(ctx.base + '/api/sessions/' + session.id + '/start', { method: 'POST' });
        const result = await response.json();
        assert.equal(response.status, 200, JSON.stringify(result));
        assert.ok(result.ok);
        await session.process.exited;
        assert.equal(session.process.exitCode, 0);
        await waitForWorkerLog(session.process.logPath, ['cwd-selected']);
    });

    it('runs a template launcher with expanded placeholders', async () => {
        const ctx = await startTestHub({
            worker: { stopTimeoutMs: 100, sigtermGraceMs: 200, sigkillGraceMs: 1000 },
            launcher: {
                kind: 'command',
                command: [process.execPath, FIXTURE, '--config', '{config}', '--session', '{session}'],
                args: ['--data-dir', '{data_dir}'],
            },
        });
        hubs.push(ctx);
        const session = ctx.hub.registry.create('sup-command');
        const started = await ctx.hub.supervisor.start(session);
        assert.equal(started.ok, true, started.error);
        assert.equal(session.process.command, process.execPath);
        assert.deepEqual(session.process.args.slice(0, 2), [FIXTURE, '--config']);
        await until(() => session.identity.state === 'live', { label: 'fixture identity', timeout: 5000 });
        const stopped = await ctx.hub.supervisor.stop(session);
        assert.equal(stopped.how, 'shutdown-signal');
    });
});

describe('process identity helpers', () => {
    it('matches direct and bundled musl worker commands in procfs', { skip: process.platform !== 'linux' }, t => {
        const proc = fs.mkdtempSync(join(tmpdir(), 'simplex proc '));
        t.after(() => fs.rmSync(proc, { recursive: true, force: true }));
        const lib = '/opt/Simplex Worker/lib';
        const loader = lib + '/ld-musl-x86_64.so.1';
        const worker = '/opt/Simplex Worker/bin/simplex_worker';
        const config = '/tmp/managed allocation/config/config.yaml';
        const flags = ['--config', config, '--session', 'demo', '--threads', '2'];
        const prefix = [loader, '--library-path', lib, worker + '.bin'];
        function matches(argv) {
            writeFileSync(join(proc, 'cmdline'), argv.join('\0') + '\0');
            return matchesLinuxWorkerCommand(proc, config, 'demo');
        }
        assert.equal(matches([worker, ...flags]), true);
        fs.symlinkSync(loader, join(proc, 'exe'));
        assert.equal(matches([...prefix, ...flags]), true);
        for (const argv of [
            ['/another/lib/ld-musl-x86_64.so.1', '--library-path', lib, worker + '.bin', ...flags],
            [loader, '--library-path', lib + '-other', worker + '.bin', ...flags],
            [loader, '--library-path', lib, '/another/bin/simplex_worker.bin', ...flags],
            [loader, '--library-path', lib, '/opt/Simplex Worker/bin/simplex_manager.bin', ...flags],
            [...prefix, '--threads', '2', ...flags],
            [...prefix, '--config', config + '.old', '--session', 'demo'],
            [...prefix, '--config', config, '--session', 'other'],
        ]) assert.equal(matches(argv), false, JSON.stringify(argv));
        fs.unlinkSync(join(proc, 'exe'));
        fs.symlinkSync('/usr/bin/other', join(proc, 'exe'));
        assert.equal(matches([...prefix, ...flags]), false);
    });

    it('does not mistake a hidden procfs entry for termination', { skip: process.platform !== 'linux' }, () => {
        const startTime = readProcessStartTime(process.pid);
        const original = fs.readFileSync;
        fs.readFileSync = (path, ...args) => {
            if (path === `/proc/${process.pid}/stat`) {
                throw Object.assign(new Error('hidden proc entry'), { code: 'ENOENT' });
            }
            return original(path, ...args);
        };
        syncBuiltinESMExports();
        try { assert.equal(processIdentity(process.pid, startTime), 'unknown'); }
        finally { fs.readFileSync = original; syncBuiltinESMExports(); }
    });
    it('keeps missing or malformed identity unknown instead of claiming termination', () => {
        assert.equal(processIdentity(process.pid, null), 'unknown');
        assert.equal(processIdentity(process.pid, 'unavailable'), 'unknown');
        assert.equal(processIdentity(-1, '123'), 'unknown');
        assert.equal(processIdentity(2147483647, null), 'unknown');
        if (process.platform === 'linux') {
            assert.equal(processIdentity(2147483647, '123'), 'gone');
            assert.equal(processIdentity(process.pid, readProcessStartTime(process.pid)), 'same');
        }
    });
    it('reads a start time for a live process', () => {
        const startTime = readProcessStartTime(process.pid);
        assert.equal(typeof startTime, 'string');
        assert.match(startTime, /^\d+$/);
    });

    it('distinguishes the recorded incarnation from a different one', () => {
        const startTime = readProcessStartTime(process.pid);
        assert.equal(isSameProcess(process.pid, startTime), true);
        assert.equal(isSameProcess(process.pid, '1'), false);
        assert.equal(isSameProcess(999999, null), false);
        assert.equal(isSameProcess(0, null), false);
    });
});
