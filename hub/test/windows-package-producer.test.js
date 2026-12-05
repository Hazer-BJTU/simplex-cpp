import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse, stringify } from 'yaml';

const path = '.github/workflows/windows-baseline.yml';
const original = readFileSync(new URL('../../' + path, import.meta.url), 'utf8');
const checker = fileURLToPath(new URL('../scripts/check-windows-package-producer.mjs', import.meta.url));

function fixture(t) {
    const cwd = mkdtempSync(join(tmpdir(), 'simplex workflow '));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
    git('init', '-q');
    git('config', 'core.autocrlf', 'false');
    mkdirSync(join(cwd, dirname(path)), { recursive: true });
    function commit() {
        git('add', '-A');
        git('-c', 'commit.gpgSign=false', '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
            'commit', '-qm', 'workflow');
        return git('rev-parse', 'HEAD');
    }
    const check = (before, after, ...options) => spawnSync(process.execPath, [checker, before, after, ...options],
        { cwd, encoding: 'utf8', windowsHide: true });
    writeFileSync(join(cwd, path), original);
    return { cwd, check, commit, git };
}

test('runtime_from compares both committed producer definitions', t => {
    const repo = fixture(t);
    const base = repo.commit();
    function check(edit, expected) {
        const workflow = parse(original);
        edit(workflow);
        writeFileSync(join(repo.cwd, path), stringify(workflow));
        const result = repo.check(base, repo.commit());
        assert.equal(result.status, expected, result.stderr);
        if (expected) assert.match(result.stderr, /Package-producing workflow definition changed/);
    }
    check(w => { w.jobs['installed-runtime'].steps.push({ run: 'Write-Host verifier' }); }, 0);
    check(w => { w.jobs.baseline.steps.find(step => step.uses?.endsWith('/windows-worker-package')).with.configurations = 'Release'; }, 1);
    check(w => { w.jobs.baseline.steps.find(step => step.run?.includes('npm.cmd pack')).run += '\nWrite-Host changed'; }, 1);
    check(w => { w.env = { CXXFLAGS: '/Od' }; }, 1);
    check(w => { w.jobs.baseline['runs-on'] = 'another-runner'; }, 1);
});

test('runtime_from checks the source and destination of Git renames before package reuse', t => {
    const repo = fixture(t);
    const input = 'cmake/windows/WORKER_PACKAGE.md';
    const verifier = 'cmake/windows/test/clean-runtime';
    mkdirSync(join(repo.cwd, verifier), { recursive: true });
    writeFileSync(join(repo.cwd, input), 'packaged resource\n');
    const producer = repo.commit();
    renameSync(join(repo.cwd, input), join(repo.cwd, verifier, 'guide.md'));
    const movedInput = repo.commit();
    assert.match(repo.git('diff', '-M', '--name-status', producer, movedInput), /^R100\s/);
    for (const options of [[], ['--paths-only']]) {
        const result = repo.check(producer, movedInput, ...options);
        assert.equal(result.status, 1, result.stderr);
        assert.ok(result.stderr.includes(input), result.stderr);
    }
    renameSync(join(repo.cwd, verifier, 'guide.md'), join(repo.cwd, verifier, 'acceptance.md'));
    const movedVerifier = repo.commit();
    for (const options of [[], ['--paths-only']]) {
        const result = repo.check(movedInput, movedVerifier, ...options);
        assert.equal(result.status, 0, result.stderr);
    }
});

test('changing the shared Windows package action requires fresh packages', t => {
    const repo = fixture(t);
    const file = '.github/actions/windows-worker-package/action.yml';
    mkdirSync(join(repo.cwd, dirname(file)), { recursive: true });
    writeFileSync(join(repo.cwd, file), 'description: original package build\n');
    const producer = repo.commit();
    writeFileSync(join(repo.cwd, file), 'description: changed package build\n');
    const result = repo.check(producer, repo.commit(), '--paths-only');
    assert.equal(result.status, 1);
    assert.ok(result.stderr.includes(file), result.stderr);
});
