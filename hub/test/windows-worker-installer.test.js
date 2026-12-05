import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile, copyFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, parse, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { test } from 'node:test';
import * as tar from 'tar';
import { validateArchive } from '../src/install/archive.ts';
import { acquireLock } from '../src/install/files.ts';
import { validatePlatform } from '../src/install/host.ts';
import { destinationPath, InstallationTransaction } from '../src/install/transaction.ts';
import { powershellQuote, windowsPathComponent } from '../src/install/windows.ts';
import { windowsPowerShell } from '../src/windows-shell.ts';

const execute = promisify(execFile);
const windows = process.platform === 'win32';
const archive = process.env.SIMPLEX_WINDOWS_TEST_ARCHIVE;
const cli = process.env.SIMPLEX_E2E_HUB_CLI || resolve(import.meta.dirname, '../bin/simplex-hub.ts');
const fixture = resolve(import.meta.dirname, 'fixtures/windows-release.cjs');

async function scratch(t) {
    const folder = await mkdtemp(join(tmpdir(), 'simplex installer 🐈 '));
    t.after(() => rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    return folder;
}

test('Windows archive names have one filesystem identity', async t => {
    for (const name of ['CON.txt', 'Lpt¹', 'COM3', 'trailing.', 'trailing ', 'alternate:stream']) {
        assert.equal(windowsPathComponent(name), false, name);
    }
    assert.equal(windowsPathComponent('release 猫.yml'), true);
    assert.doesNotThrow(() => validatePlatform('windows-amd64', 'win32', 'x64', undefined));
    assert.throws(() => validatePlatform('windows-amd64', 'linux', 'x64', undefined), /Windows x64/);
    assert.throws(() => validatePlatform('windows-amd64', 'win32', 'arm64', undefined), /Windows x64/);
    const home = await scratch(t);
    await mkdir(join(home, 'worker'));
    await writeFile(join(home, 'worker', 'Notes'), 'notes');
    await writeFile(join(home, 'worker', 'second'), 'other notes');
    const file = join(home, 'names.tar');
    // A portable tar fixture can carry both spellings even on a case-insensitive volume.
    await tar.c({ cwd: home, file, onWriteEntry(entry) {
        if (entry.path === 'worker/second') entry.path = 'worker/notes';
    } }, ['worker']);
    await assert.rejects(validateArchive(file, 'worker', 'windows-amd64'), /Conflicting Windows archive names/);
});

test('Windows rejects an inherited installer workspace and ambiguous destinations', { skip: !windows }, async t => {
    const home = await scratch(t);
    const tx = new InstallationTransaction(join(home, 'worker'));
    await mkdir(tx.work, { recursive: true });
    const marker = join(tx.work, 'retain.txt');
    await writeFile(marker, 'keep');
    await assert.rejects(tx.open(), /private owner-only/);
    assert.equal(await readFile(marker, 'utf8'), 'keep');
    for (const target of ['C:worker', '\\worker', process.env.SystemRoot, dirname(home).split('\\')[0] + '\\']) {
        await assert.rejects(destinationPath(target, home), /fully qualified|dangerous/);
    }
    const redirect = join(home, 'junction');
    await symlink(tmpdir(), redirect, 'junction');
    await assert.rejects(destinationPath(join(redirect, 'worker'), home), /junction/);
    await assert.rejects(destinationPath(tx.work, home), /reserved installer workspace/);
    const longest = new InstallationTransaction(await destinationPath(join(home, 'x'.repeat(255)), home));
    await longest.open();
    await longest.close();
});

async function pauseReplacement(t, destination, next, phase = 'beforePublish') {
    const transaction = pathToFileURL(resolve(import.meta.dirname, '../src/install/transaction.ts')).href;
    const script = `import { destinationPath, InstallationTransaction } from ${JSON.stringify(transaction)};
        const tx = new InstallationTransaction(await destinationPath(process.argv[1]));
        await tx.open();
        const pause = async () => { process.stdout.write("paused\\n"); await new Promise(() => {}); };
        if (process.argv[3] === 'beforePublish') await tx.replace(process.argv[2], pause);
        else await tx.replace(process.argv[2], undefined, pause);`;
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, destination, next, phase],
        { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const closed = once(child, 'close');
    t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill(); await closed; });
    const output = once(child.stdout, 'data').then(([data]) => String(data).trim());
    assert.equal(await Promise.race([output, closed.then(() => 'owner exited')]), 'paused');
    return async () => { child.kill('SIGKILL'); await closed; };
}

async function writeUnversionedAttempt(tx, record) {
    const name = `attempt-${randomUUID()}`;
    await rename(join(tx.work, record.attempt), join(tx.work, name));
    record.attempt = name;
    await writeFile(join(tx.work, 'transaction.json'), JSON.stringify(record));
}

test('an independent Windows installer is excluded and recovers an interrupted replacement',
    { skip: !windows, timeout: 90000 }, async t => {
        const home = await scratch(t);
        const destination = join(home, 'Worker Home');
        const next = join(home, 'prepared');
        await mkdir(destination);
        await mkdir(next);
        await writeFile(join(destination, 'version'), 'old');
        await writeFile(join(next, 'version'), 'new');
        const interrupt = await pauseReplacement(t, destination, next);
        const competing = new InstallationTransaction(await destinationPath(join(home, 'worker home'), home));
        try {
            await assert.rejects(competing.open(), /lock|EBUSY/i);
        } finally {
            // A failed exclusion assertion must still release its helper process.
            await competing.close();
        }
        await interrupt();
        const recovery = new InstallationTransaction(await destinationPath(destination, home));
        const journal = join(recovery.work, 'transaction.json');
        const original = await readFile(journal, 'utf8');
        const record = JSON.parse(original);
        // This is the attempt grammar accepted by 3dcbfdd before it touches the live tree.
        assert.doesNotMatch(record.attempt, /^attempt-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
        delete record.trees;
        const incomplete = JSON.stringify(record);
        await writeFile(journal, incomplete);
        await assert.rejects(recovery.open(), /Invalid installation recovery journal/);
        await assert.rejects(stat(destination), { code: 'ENOENT' });
        assert.equal(await readFile(join(recovery.work, record.attempt, 'previous', 'version'), 'utf8'), 'old');
        assert.equal(await readFile(join(recovery.work, record.attempt, 'prepared', 'version'), 'utf8'), 'new');
        assert.equal(await readFile(journal, 'utf8'), incomplete);
        await writeFile(journal, original);
        await recovery.open();
        try {
            assert.equal(await readFile(join(destination, 'version'), 'utf8'), 'old');
            assert.deepEqual(await readdir(recovery.work), ['lock']);
            const candidate = join(home, 'new-candidate');
            await mkdir(candidate);
            await writeFile(join(candidate, 'version'), 'replacement');
            await assert.rejects(recovery.replace(candidate, undefined, async directory => {
                assert.equal(directory, await realpath(destination));
                assert.equal(await readFile(join(directory, 'version'), 'utf8'), 'replacement');
                throw new Error('startup probe refused the new tree');
            }), /startup probe refused/);
            assert.equal(await readFile(join(destination, 'version'), 'utf8'), 'old');
        } finally { await recovery.close(); }
    });

test('distinct Windows directory entries keep independent locks and recovery journals',
    { skip: !windows, timeout: 90000 }, async t => {
        const home = await scratch(t);
        const first = join(home, 'Straße'), second = join(home, 'Strasse'), next = join(home, 'next');
        for (const path of [first, second, next]) await mkdir(path);
        assert.notEqual((await stat(first, { bigint: true })).ino, (await stat(second, { bigint: true })).ino);
        await writeFile(join(first, 'version'), 'first');
        await writeFile(join(second, 'version'), 'second');
        const a = new InstallationTransaction(await destinationPath(first, home));
        const b = new InstallationTransaction(await destinationPath(second, home));
        const oldKey = createHash('sha256').update(a.destination.toUpperCase()).digest('hex').slice(0, 16);
        const legacy = join(dirname(a.destination), '.simplex-install-' + oldKey);
        const interrupt = await pauseReplacement(t, first, next);
        await b.open();
        let unexpectedLock;
        try {
            await assert.rejects(async () => { unexpectedLock = await acquireLock(join(legacy, 'lock')); }, /lock|EBUSY/i);
        } finally { await unexpectedLock?.(); await b.close(); }
        await interrupt();
        await b.open();
        await b.close();
        assert.equal(await readFile(join(second, 'version'), 'utf8'), 'second');
        await assert.rejects(stat(first), { code: 'ENOENT' });

        const journal = await readFile(join(a.work, 'transaction.json'), 'utf8');
        const backup = join(b.work, JSON.parse(journal).attempt, 'previous');
        await mkdir(backup, { recursive: true });
        await writeFile(join(backup, 'version'), 'foreign');
        await writeFile(join(b.work, 'transaction.json'), journal);
        await assert.rejects(b.open(), /Unverified installation recovery destination/);
        assert.equal(await readFile(join(b.work, 'transaction.json'), 'utf8'), journal);
        assert.equal(await readFile(join(backup, 'version'), 'utf8'), 'foreign');
        assert.equal(await readFile(join(second, 'version'), 'utf8'), 'second');
        await a.open();
        await a.close();
        assert.equal(await readFile(join(first, 'version'), 'utf8'), 'first');

        const unlockOld = await acquireLock(join(legacy, 'lock'));
        try { await assert.rejects(a.open(), /lock|EBUSY/i); }
        finally { await a.close(); await unlockOld(); }
        await writeFile(join(legacy, 'transaction.json'), '{"hadDestination":true}');
        await assert.rejects(a.open(), /no verified destination/);
        assert.equal(await readFile(join(legacy, 'transaction.json'), 'utf8'), '{"hadDestination":true}');
    });

test('interrupted fresh publication only discards its own tree', { skip: !windows }, async t => {
    const home = await scratch(t);
    const destination = join(home, 'worker'), next = join(home, 'next'), ours = join(home, 'original candidate');
    await mkdir(next);
    const interrupt = await pauseReplacement(t, destination, next, 'afterPublish');
    await interrupt();
    const tx = new InstallationTransaction(destination);
    await rename(destination, ours);
    await mkdir(destination);
    await writeFile(join(destination, 'version'), 'installed later');
    await assert.rejects(tx.open(), /Installation recovery conflict/);
    assert.equal(await readFile(join(destination, 'version'), 'utf8'), 'installed later');
    await rename(destination, join(home, 'retain later install'));
    await rename(ours, destination);
    // 4b7492d wrote directory IDs with an unversioned attempt name.
    await writeUnversionedAttempt(tx, JSON.parse(await readFile(join(tx.work, 'transaction.json'), 'utf8')));
    await tx.open();
    try { await assert.rejects(stat(destination), { code: 'ENOENT' }); }
    finally { await tx.close(); }
});

test('the Windows CLI preserves a later installation and the interrupted backup on conflict',
    { skip: !windows || !archive, timeout: 120000 }, async t => {
        const home = await scratch(t);
        const target = join(home, 'worker'), later = join(home, 'later'), candidate = join(home, 'candidate');
        const install = (directory, ...flags) => execute(process.execPath, ['--require', fixture, cli, 'install-worker',
            '--platform', 'windows-amd64', '--directory', directory, '--no-update-path', ...flags],
            { cwd: home, env: { ...process.env, SIMPLEX_TEST_ARCHIVE: archive }, windowsHide: true, timeout: 90000 });
        await install(target);
        await writeFile(join(target, 'BUILD-INFO.json'), '{"sourceRevision":"previous"}\n');
        await mkdir(candidate);
        const interrupt = await pauseReplacement(t, target, candidate);
        await interrupt();
        const tx = new InstallationTransaction(target);
        const journal = join(tx.work, 'transaction.json');
        const record = JSON.parse(await readFile(journal, 'utf8'));
        // An older publisher can install a complete same-version tree into the vacant name.
        await install(later);
        const info = await readFile(join(later, 'BUILD-INFO.json'), 'utf8');
        const id = (await stat(later, { bigint: true })).ino;
        await rename(later, target);
        for (const legacy of [false, true]) {
            if (legacy) {
                delete record.trees; // 3dcbfdd bound only the target.
                await writeUnversionedAttempt(tx, record);
            }
            const attempt = join(tx.work, record.attempt);
            const before = await readFile(journal, 'utf8');
            await assert.rejects(install(target, ...(legacy ? ['--reinstall'] : [])), error => {
                assert.match(error.stderr, /Installation recovery conflict/);
                assert.doesNotMatch(error.stdout, /already current/);
                return true;
            });
            assert.equal((await stat(target, { bigint: true })).ino, id);
            assert.equal(await readFile(join(target, 'BUILD-INFO.json'), 'utf8'), info);
            assert.equal(await readFile(join(attempt, 'previous', 'BUILD-INFO.json'), 'utf8'), '{"sourceRevision":"previous"}\n');
            assert.equal(await readFile(journal, 'utf8'), before);
            assert.deepEqual((await readdir(attempt)).sort(), ['prepared', 'previous']);
        }
        // An older target-bound journal can still restore its backup into an empty slot.
        await rename(target, later);
        await tx.open();
        try { assert.equal(JSON.parse(await readFile(join(target, 'BUILD-INFO.json'), 'utf8')).sourceRevision, 'previous'); }
        finally { await tx.close(); }
    });

async function updatedPath(text, bin) {
    const script = `$ErrorActionPreference='Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -TypeDefinition ([IO.File]::ReadAllText($env:SIMPLEX_TEST_HELPER))
[SimplexWorkerInstaller]::UserPathWithBin($env:SIMPLEX_TEST_PATH,
    [Microsoft.Win32.RegistryValueKind]::ExpandString,$env:SIMPLEX_TEST_BIN)`;
    const { stdout } = await execute(windowsPowerShell(), ['-NoProfile', '-NonInteractive', '-Command', script], {
        env: { ...process.env, SIMPLEX_TEST_HELPER: resolve(import.meta.dirname, '../src/install/windows-installer.cs'),
            SIMPLEX_TEST_PATH: text, SIMPLEX_TEST_BIN: bin }, windowsHide: true,
    });
    return stdout.trimEnd();
}

test('Windows user PATH deduplicates verified directories and preserves unresolved entries', { skip: !windows }, async t => {
    const home = await scratch(t);
    const bin = join(home, 'Worker', 'bin');
    await mkdir(bin, { recursive: true });
    // The drive or share identifies the same volume even when TEMP itself
    // distinguishes case in its child names.
    const { root } = parse(bin);
    const volume = root === root.toUpperCase() ? root.toLowerCase() : root.toUpperCase();
    const alias = volume + bin.slice(root.length);
    const rest = '%SystemRoot%;C:\\two';
    assert.equal(await updatedPath(`${bin};${alias}\\;${rest}`, bin), `${bin};${rest}`);
    const missing = join(home, 'Missing', 'bin'), other = join(home, 'missing', 'bin');
    assert.equal(await updatedPath(`${other};${rest}`, missing), `${missing};${other};${rest}`);
});

test('Windows user PATH preserves both case-sensitive directories', { skip: !windows }, async t => {
    const root = await scratch(t);
    try { await execute('fsutil.exe', ['file', 'setCaseSensitiveInfo', root, 'enable'], { windowsHide: true }); }
    catch { return t.skip('per-directory case sensitivity is unavailable on this volume or account'); }
    const first = join(root, 'Foo', 'bin'), second = join(root, 'foo', 'bin');
    await mkdir(first, { recursive: true });
    await mkdir(second, { recursive: true });
    // fsutil can exit with zero even when the account cannot enable the flag.
    // Check the two fixture identities before exercising the installer.
    if ((await stat(first, { bigint: true })).ino === (await stat(second, { bigint: true })).ino) {
        return t.skip('this scratch directory resolves both case variants to the same directory');
    }
    assert.equal(await updatedPath(`${first};%SystemRoot%;${second}`, second), `${second};${first};%SystemRoot%`);
});

test('PowerShell can run the printed installation commands with every single quote spelling', { skip: !windows }, async () => {
    const path = "D:\\O’Brien's ‘tools‚‛";
    const script = '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)\n' + powershellQuote(path);
    const { stdout } = await execute(windowsPowerShell(), ['-NoProfile', '-NonInteractive', '-EncodedCommand',
        Buffer.from(script, 'utf16le').toString('base64')], { windowsHide: true });
    assert.equal(stdout.trimEnd(), path);
});

test('installed CLI verifies a Windows archive before replacing the working installation',
    { skip: !windows || !archive, timeout: 120000 }, async t => {
        const home = await scratch(t);
        // The installation fits the Windows loader; the temporary extraction
        // tree plus a dependent DLL name would exceed MAX_PATH.
        const target = join(home, 'p'.repeat(Math.max(12, 120 - home.length)), "worker's 安装");
        const args = ['--require', fixture, cli, 'install-worker', '--platform', 'windows-amd64',
            '--directory', target, '--no-update-path'];
        const install = (file, more = []) => execute(process.execPath, [...args, ...more],
            { cwd: home, env: { ...process.env, SIMPLEX_TEST_ARCHIVE: file }, windowsHide: true, timeout: 90000 });
        const result = await install(archive);
        assert.match(result.stdout, /Installed worker/);
        const bin = join(target, 'bin/simplex.exe');
        const original = await execute(bin, ['--version'], { cwd: home, windowsHide: true });
        const metadata = await readFile(join(target, '.simplex-worker-install.json'), 'utf8');
        assert.equal(JSON.parse(metadata).platform, 'windows-amd64');
        assert.match((await install(archive)).stdout, /already current/);
        const corrupt = join(home, basename(archive));
        await copyFile(archive, corrupt);
        await writeFile(join(home, 'SHA256SUMS'), '0'.repeat(64) + '  ' + basename(archive) + '\n');
        await assert.rejects(install(corrupt, ['--reinstall']), /checksum mismatch/i);
        assert.equal((await execute(bin, ['--version'], { cwd: home, windowsHide: true })).stdout, original.stdout);
        assert.equal(await readFile(join(target, '.simplex-worker-install.json'), 'utf8'), metadata);
        await rm(join(target, 'bin/simplex_core.dll'));
        await assert.rejects(install(archive), /incomplete; use --reinstall/);
        assert.match((await install(archive, ['--reinstall'])).stdout, /Installed worker/);
        assert.ok((await execute(bin, ['--version'], { cwd: home, windowsHide: true })).stdout.trim());
        // Emulate an older install receipt; no historical Windows release is needed.
        const receipt = join(target, '.simplex-worker-install.json');
        await writeFile(receipt, JSON.stringify({ ...JSON.parse(metadata), version: '0.0.1' }));
        await writeFile(join(target, 'older-release-only.txt'), 'retired');
        assert.match((await install(archive)).stdout, /Installed worker/);
        assert.equal(JSON.parse(await readFile(receipt, 'utf8')).version, original.stdout.trim());
        assert.ok(!(await readdir(target)).includes('older-release-only.txt'));
    });
