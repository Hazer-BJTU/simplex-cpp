/** Management transport regressions; subprocess fixtures never access worker data. */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, win32 } from 'node:path';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { ManagedLauncher } from '../src/launch/managed-launcher.ts';
import { managementPolicy, separateLocalRoot } from '../src/launch/managed-sessions.ts';
import {
    serializeManagementRequest, executeManagement, ManagementError, validateAllocation,
} from '../src/launch/management.ts';

const reference = { allocationId: 'demo-1', directory: '/target only/allocations/demo-1' };
const request = { version: 1, request_id: 'request-1', allocation_id: reference.allocationId,
    directory: reference.directory, operation: 'inspect' };
const success = { version: 1, request_id: request.request_id, ok: true, result: { status: 'ready' } };
const encodedRequest = Buffer.from(JSON.stringify(request)).toString('base64');
const local = { ...reference, directory: join(tmpdir(), 'target only', reference.allocationId) };
const base = { executable: '/opt/simplex install/bin/simplex', cwd: tmpdir(), env: { FIXTURE: 'value' } };

function child(code, args = []) {
    return { command: process.execPath, args: ['-e', code, ...args], cwd: tmpdir(), env: {} };
}

function emits(value, exitCode = 0) {
    return child(`process.stdout.write(${JSON.stringify(JSON.stringify(value))}); process.exitCode = ${exitCode};`);
}

async function rejects(invocation, kind, code) {
    await assert.rejects(executeManagement(invocation, request.request_id), error => {
        assert.ok(error instanceof ManagementError);
        assert.equal(error.kind, kind);
        assert.equal(error.code, code);
        assert.equal(error.outcome, kind === 'manager' ? 'reported' : 'unknown');
        return true;
    });
}

test('management local command encodes Unicode source verbatim, without resolving target paths', () => {
    const launcher = new ManagedLauncher({ ...base, target: { kind: 'local' } });
    const input = { ...request, directory: local.directory, operation: 'prepare', configuration: '# 注释\nunknown: "秘密"\n' };
    const invocation = launcher.buildManagementInvocation(input);
    assert.equal(invocation.command, base.executable);
    assert.equal(invocation.cwd, base.cwd);
    assert.deepEqual(invocation.args.slice(0, 2), ['manage', '--request']);
    assert.deepEqual(JSON.parse(Buffer.from(invocation.args[2], 'base64').toString('utf8')), input);
    const config = join(local.directory, 'config', 'config.yaml');
    assert.deepEqual(launcher.buildWorkerInvocation(local, config,
        ['--session', 'demo', '--threads', '2']).args,
    ['run', '--config', config, '--session', 'demo', '--threads', '2']);
});

test('SSH uses no PTY and POSIX quoting preserves each argument without executing metacharacters',
    { skip: process.platform === 'win32' && 'requires /bin/sh' }, () => {
    const executable = "/remote/it's a path/$(touch SHOULD_NOT_EXIST)/simplex";
    const options = { ...base, executable,
        target: { kind: 'ssh', command: 'ssh', args: ['-p', '2222', '-i', '/keys/id', '-tt'], host: 'user@remote' } };
    const launcher = new ManagedLauncher(options);
    const invocation = launcher.buildManagementInvocation(request);
    assert.deepEqual(invocation.args.slice(0, -1), ['-p', '2222', '-i', '/keys/id', '-tt', '-T', '--', 'user@remote']);
    // Parse using an actual POSIX shell, but only print the resulting argv.
    const parse = command => execFileSync('/bin/sh', ['-c', `set -- ${command}; printf '%s\\0' "$@"`]);
    assert.deepEqual(parse(invocation.args.at(-1)).toString().split('\0').slice(0, -1),
        [executable, 'manage', '--request', encodedRequest]);
    const run = launcher.buildWorkerInvocation(reference, `${reference.directory}/config/config.yaml`, ['--session', "a'b"]);
    assert.deepEqual(parse(run.args.at(-1)).toString().split('\0').slice(0, -1),
        [executable, 'run', '--config', `${reference.directory}/config/config.yaml`, '--session', "a'b"]);
    options.target.host = 'different-target';
    options.env.FIXTURE = 'changed';
    assert.equal(launcher.buildManagementInvocation(request).args.at(-2), 'user@remote');
    assert.equal(launcher.buildManagementInvocation(request).env.FIXTURE, 'value');
});

test('Docker manager and worker use the same explicit context and existing container, without TTY or bind mounts', () => {
    const launcher = new ManagedLauncher({ ...base,
        target: { kind: 'docker', command: '/usr/bin/docker', args: ['--context', 'remote'], container: 'worker-1' } });
    const invocation = launcher.buildManagementInvocation(request);
    assert.deepEqual(invocation.args, ['--context', 'remote', 'exec', 'worker-1', base.executable,
        'manage', '--request', encodedRequest]);
    const run = launcher.buildWorkerInvocation(reference, `${reference.directory}/config/config.yaml`, []);
    assert.deepEqual(run.args.slice(0, 5), invocation.args.slice(0, 5));
    assert.equal(run.command, invocation.command);
    assert.equal(run.cwd, base.cwd);
});

test('invalid allocation identities, non-normalized paths and unsafe destinations fail before spawning', () => {
    for (const directory of ['relative', '/', '/x/../y', '/x/./y', '/x//y', '/x/', '/x\0y']) {
        assert.throws(() => serializeManagementRequest({ ...request, directory }), /normalized absolute/);
    }
    for (const allocation_id of ['', '../other', 'a'.repeat(129)]) {
        assert.throws(() => serializeManagementRequest({ ...request, allocation_id }), /identity/);
    }
    assert.throws(() => serializeManagementRequest({ ...request, request_id: 'with spaces' }), /identity/);
    assert.throws(() => new ManagedLauncher({ ...base,
        target: { kind: 'ssh', command: 'ssh', args: [], host: '-oProxyCommand=bad' } }), /transport/);
    const launcher = new ManagedLauncher({ ...base, target: { kind: 'local' } });
    assert.throws(() => launcher.buildWorkerInvocation(reference, '/unrelated/config.yaml', []), /allocation/);
    for (const flag of ['--config', '--config=/other', '-c', '-c/other', '--conf=/other']) {
        assert.throws(() => launcher.buildWorkerInvocation(local,
            join(local.directory, 'config', 'config.yaml'), [flag]), /override/);
    }
});

test('Windows targets accept complete volumes and preserve the remote POSIX boundary', () => {
    for (const directory of ['C:/worker space/猫', 'D:\\root\\child', '\\\\server\\share\\child',
        '\\\\?\\C:\\root\\child', '\\\\?\\UNC\\server\\share\\child']) {
        assert.doesNotThrow(() => validateAllocation({ ...reference, directory }, win32));
        assert.throws(() => serializeManagementRequest({ ...request, directory }), /normalized absolute/);
    }
    for (const directory of ['C:', 'C:\\', '\\root', '/root', 'C:relative', 'C:\\x\\..\\y', 'C:\\a\\\\b',
        '\\\\server\\share', '\\\\server\\share\\', '\\\\.\\pipe\\test', '\\\\?\\GLOBALROOT\\Device\\test']) {
        assert.throws(() => validateAllocation({ ...reference, directory }, win32), /normalized absolute/);
    }
});

test('disjoint local roots include missing suffixes on the target filesystem', t => {
    const base = mkdtempSync(join(tmpdir(), 'managed paths '));
    t.after(() => rmSync(base, { recursive: true, force: true }));
    const config = { dataDir: join(base, 'Hub Data') };
    const check = root => separateLocalRoot(config, { target: { kind: 'local' }, root });
    for (const path of [config.dataDir, base, join(config.dataDir, 'workers')]) {
        assert.throws(() => check(path), /separate/);
    }
    if (process.platform === 'win32') assert.throws(() => check(join(base, 'HUB DATA', 'workers')), /separate/);
    assert.doesNotThrow(() => check(join(base, 'Hub Data-workers')));
});

test('every transport requires a fully qualified Hub-local cwd', () => {
    const invalid = process.platform === 'win32' ? ['relative', '/ambiguous', '\\ambiguous', 'C:relative'] : ['relative'];
    for (const [target, root] of [[{ kind: 'local' }, tmpdir()],
        [{ kind: 'docker', command: 'docker', container: 'test', args: [] }, '/allocations']]) {
        const policy = { ...base, target, root };
        assert.doesNotThrow(() => managementPolicy(policy));
        for (const cwd of invalid) {
            assert.throws(() => managementPolicy({ ...policy, cwd }), /absolute Hub-local/);
        }
    }
});

test('large sources use UTF-8 stdin through local, SSH and Docker invocations', async () => {
    const configuration = '# ' + '🐈'.repeat(50000) + '\n';
    for (const target of [{ kind: 'local' }, { kind: 'ssh', command: 'ssh', args: [], host: 'target' },
        { kind: 'docker', command: 'docker', args: [], container: 'target' }]) {
        const input = { ...request, directory: target.kind === 'local' ? local.directory : request.directory,
            operation: 'prepare', configuration };
        const invocation = new ManagedLauncher({ ...base, target }).buildManagementInvocation(input);
        assert.deepEqual(JSON.parse(invocation.stdin), input);
        assert.match(invocation.args.join(' '), /--request-stdin/);
        assert.ok(invocation.args.join(' ').length < 256);
        if (target.kind === 'docker') assert.deepEqual(invocation.args.slice(0, 3), ['exec', '-i', 'target']);
        if (target.kind === 'ssh') assert.deepEqual(invocation.args.slice(0, 3), ['-T', '--', 'target']);
        const probe = child(`const r = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
            process.stdout.write(JSON.stringify({version: 1, request_id: r.request_id, ok: true, result: r}));`);
        const reply = await executeManagement({ ...probe, stdin: invocation.stdin }, input.request_id);
        assert.deepEqual(reply.result, input);
    }
});

test('a manager receives a mutation once, after checking stdin support only when argv cannot carry it', async t => {
    const directory = mkdtempSync(join(tmpdir(), 'manage transport '));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const trace = join(directory, 'invocations');
    const transport = join(directory, 'docker.cjs');
    writeFileSync(transport, `
        const fs = require('node:fs');
        const args = process.argv.slice(2);
        const flag = args[args.indexOf('manage') + 1];
        fs.appendFileSync(process.env.TRACE, flag + '\\n');
        if (flag === '--help') console.log(process.env.USAGE);
        else {
            const json = flag === '--request' ? Buffer.from(args.at(-1), 'base64') : fs.readFileSync(0);
            const { request_id, configuration } = JSON.parse(json);
            console.log(JSON.stringify({ version: 1, request_id, ok: true, result: { length: configuration.length } }));
        }`);
    const manage = (size, usage) => new ManagedLauncher({ ...base, env: { TRACE: trace, USAGE: usage },
        target: { kind: 'docker', command: process.execPath, args: [transport], container: 'target' } })
        .manage(reference, request.request_id, { operation: 'prepare', configuration: 'x'.repeat(size) });
    const calls = () => readFileSync(trace, 'utf8').trim().split('\n');
    const old = 'Usage: simplex manage --request BASE64';
    if (process.platform !== 'win32') {
        assert.equal((await manage(32768, old)).result.length, 32768);
        assert.deepEqual(calls(), ['--request']);
    }
    writeFileSync(trace, '');
    await assert.rejects(manage(160000, old), /upgrade the target manager.*not sent/i);
    assert.deepEqual(calls(), ['--help']);
    writeFileSync(trace, '');
    assert.equal((await manage(160000, old + ' | --request-stdin')).result.length, 160000);
    assert.deepEqual(calls(), ['--help', '--request-stdin']);
});

test('large stdout and stderr are drained concurrently, without exec maxBuffer limits', async () => {
    const result = await executeManagement(child(`
        const { once } = require('node:events');
        async function write(stream, text) {
            for (let i = 0; i < 160; ++i) {
                if (!stream.write(text)) await once(stream, 'drain');
            }
        }
        (async () => {
            process.stdout.write('{"version":1,"request_id":"request-1","ok":true,"result":{"text":"');
            await Promise.all([write(process.stdout, 'x'.repeat(65536)), write(process.stderr, 'y'.repeat(65536))]);
            process.stdout.write('"}}');
        })();
    `), request.request_id);
    assert.equal(result.result.text.length, 10 * 1024 * 1024);
    assert.equal(result.diagnostics.length, 10 * 1024 * 1024);
});

test('UTF-8 split across pipe chunks is decoded only after complete collection', async () => {
    const result = await executeManagement(child(`
        const bytes = Buffer.from(JSON.stringify({version:1,request_id:'request-1',ok:true,result:{text:'🌍你好'}}));
        let i = 0;
        const timer = setInterval(() => {
            if (i === bytes.length) clearInterval(timer);
            else process.stdout.write(bytes.subarray(i, ++i));
        }, 1);
    `), request.request_id);
    assert.equal(result.result.text, '🌍你好');
});

test('success is not accepted until process exit, including success followed by a failed exit', async () => {
    await rejects(emits(success, 7), 'transport', 'nonzero_exit');
    await rejects(child(`process.stdout.write(${JSON.stringify(JSON.stringify(success))}); process.kill(process.pid, 'SIGTERM');`),
        'transport', process.platform === 'win32' ? 'nonzero_exit' : 'terminated');
});

test('partial, additional and malformed responses cannot turn into empty state or successful deletion', async () => {
    for (const response of ['', '{', JSON.stringify(success) + '\n{}', 'diagnostic\n' + JSON.stringify(success)]) {
        await rejects(child(`process.stdout.write(${JSON.stringify(response)});`), 'protocol', 'invalid_response');
    }
    await rejects(child("process.stdout.write(Buffer.from([0xff]));"), 'protocol', 'invalid_response');
    for (const invalid of [{ ...success, request_id: 'other' }, { ...success, version: 2 }, [], null]) {
        await rejects(emits(invalid), 'protocol', 'invalid_envelope');
    }
    for (const result of [null, [], 'ready']) {
        await rejects(emits({ ...success, result }), 'protocol', 'invalid_result');
    }
});

test('manager errors preserve private details and publication uncertainty but sanitize public messages', async () => {
    const error = { code: 'io_error', message: 'SECRET_CONFIGURATION', published: true };
    await assert.rejects(executeManagement(emits({ version: 1, request_id: request.request_id, ok: false, error }, 1),
        request.request_id), failure => {
        assert.equal(failure.kind, 'manager');
        assert.equal(failure.published, true);
        assert.equal(failure.detail, 'SECRET_CONFIGURATION');
        assert.doesNotMatch(failure.message, /SECRET_CONFIGURATION/);
        return true;
    });
    await rejects(emits({ version: 1, request_id: request.request_id, ok: false, error }), 'protocol', 'invalid_error');
    await rejects(emits({ version: 1, request_id: request.request_id, ok: false,
        error: { code: 'SECRET with spaces', message: 'detail' } }, 1), 'protocol', 'invalid_error');
});

test('missing executable and transport exit are explicit failures with no embedded argv secrets', async () => {
    const invocation = { ...child(''), command: '/missing/simplex-manager-SECRET', args: ['SECRET'] };
    await rejects(invocation, 'transport', 'spawn_failed');
    await rejects(child("process.stderr.write('ssh: connection lost'); process.exitCode=255;"), 'transport', 'invalid_response');
    await assert.rejects(executeManagement(invocation, request.request_id), error => !error.message.includes('SECRET'));
});

test('lost mutation reply is uncertain, retains published data, and is never retried automatically', async t => {
    const directory = mkdtempSync(join(tmpdir(), 'simplex-management-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const marker = join(directory, 'mutation');
    await rejects(child(`require('node:fs').appendFileSync(process.argv[1], 'published\\n');
        process.stdout.write('{'); process.exitCode=255;`, [marker]), 'transport', 'invalid_response');
    assert.equal(readFileSync(marker, 'utf8'), 'published\n');
});

test('manage facade invokes simplex manage exactly once with complete operation and reference',
    { skip: process.platform === 'win32' && 'uses a POSIX shebang executable' }, async t => {
    const directory = mkdtempSync(join(tmpdir(), 'simplex-management-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const executable = join(directory, 'simplex');
    writeFileSync(executable, `#!${process.execPath}\n
        const assert = require('node:assert/strict');
        assert.deepEqual(process.argv.slice(2,4), ['manage','--request']);
        const request = JSON.parse(Buffer.from(process.argv[4], 'base64').toString('utf8'));
        process.stdout.write(JSON.stringify({version:1,request_id:request.request_id,ok:true,result:request}));
    `, { mode: 0o700 });
    const launcher = new ManagedLauncher({ ...base, executable, target: { kind: 'local' } });
    const reply = await launcher.manage(reference, 'capture-1', {
        operation: 'capture_startup', lifecycle_id: 'life-1', expected_revision: 3,
    });
    assert.deepEqual(reply.result, { version: 1, request_id: 'capture-1',
        allocation_id: reference.allocationId, directory: reference.directory,
        operation: 'capture_startup', lifecycle_id: 'life-1', expected_revision: 3 });
});

test('SSH and Docker adapters execute through configured transport, retaining full target-only state',
    { skip: process.platform === 'win32' && 'transport fixtures use shebangs and /bin/sh' }, async t => {
    const directory = mkdtempSync(join(tmpdir(), 'simplex-management-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const executable = join(directory, 'simplex');
    const transport = join(directory, 'transport');
    writeFileSync(executable, `#!${process.execPath}\n
        const request = JSON.parse(Buffer.from(process.argv.at(-1), 'base64').toString('utf8'));
        process.stderr.write('manager diagnostics');
        process.stdout.write(JSON.stringify({version:1,request_id:request.request_id,ok:true,
            result:{backend:process.env.TEST_PERSISTENCE_BACKEND,state:{directory:request.directory, text:'x'.repeat(2*1024*1024)},readable:null}}));
    `, { mode: 0o700 });
    writeFileSync(transport, `#!${process.execPath}\n
        const { spawn } = require('node:child_process');
        const assert = require('node:assert/strict');
        const args = process.argv.slice(2);
        let child;
        if (args[0] === '-T') {
            assert.deepEqual(args.slice(0,3), ['-T','--','test-host']);
            child = spawn('/bin/sh', ['-c', args[3]], {stdio:'inherit'});
        } else {
            assert.deepEqual(args.slice(0,2), ['exec','test-container']);
            child = spawn(args[2], args.slice(3), {stdio:'inherit'});
        }
        child.on('error', () => { process.exitCode=127; });
        child.on('exit', code => { process.exitCode=code ?? 1; });
    `, { mode: 0o700 });
    for (const backend of ['json', 'sqlite']) for (const target of [
        { kind: 'ssh', command: transport, args: [], host: 'test-host' },
        { kind: 'docker', command: transport, args: [], container: 'test-container' },
    ]) {
        const launcher = new ManagedLauncher({ ...base, executable, target,
            env: { ...base.env, TEST_PERSISTENCE_BACKEND: backend } });
        const reply = await launcher.manage(reference, 'read-1', { operation: 'read_state' });
        assert.equal(reply.result.backend, backend);
        assert.equal(reply.result.state.directory, reference.directory);
        assert.equal(reply.result.state.text.length, 2 * 1024 * 1024);
        assert.equal(reply.diagnostics, 'manager diagnostics');
    }
});

test('explicit abort bounds a hung transport without treating a partial success as completion', async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 150);
    try {
        await assert.rejects(executeManagement(child(`
            process.stdout.write(${JSON.stringify(JSON.stringify(success))});
            setInterval(() => {}, 1000);
        `), request.request_id, controller.signal), error => {
            assert.equal(error.kind, 'transport');
            assert.equal(error.code, 'cancelled');
            assert.equal(error.outcome, 'unknown');
            return true;
        });
    } finally { clearTimeout(timer); }
    await assert.rejects(executeManagement(child('process.exit(99)'), request.request_id, controller.signal),
        error => error.code === 'cancelled');
});
