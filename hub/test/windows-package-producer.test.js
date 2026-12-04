import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse, stringify } from 'yaml';

const path = '.github/workflows/windows-baseline.yml';
const original = readFileSync(new URL('../../' + path, import.meta.url), 'utf8');
const checker = fileURLToPath(new URL('../scripts/check-windows-package-producer.mjs', import.meta.url));

test('runtime_from compares both committed producer definitions', t => {
    const cwd = mkdtempSync(join(tmpdir(), 'simplex workflow '));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
    git('init', '-q');
    git('config', 'core.autocrlf', 'false');
    mkdirSync(join(cwd, dirname(path)), { recursive: true });
    function commit(text) {
        writeFileSync(join(cwd, path), text);
        git('add', path);
        git('-c', 'commit.gpgSign=false', '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
            'commit', '-qm', 'workflow');
        return git('rev-parse', 'HEAD');
    }
    const base = commit(original);
    function check(edit, expected) {
        const workflow = parse(original);
        edit(workflow);
        const head = commit(stringify(workflow));
        const result = spawnSync(process.execPath, [checker, base, head], { cwd, encoding: 'utf8', windowsHide: true });
        assert.equal(result.status, expected, result.stderr);
        if (expected) assert.match(result.stderr, /Package-producing workflow definition changed/);
    }
    check(w => { w.jobs['installed-runtime'].steps.push({ run: 'Write-Host verifier' }); }, 0);
    for (const command of ['prepare.ps1', 'package_worker.py', 'npm.cmd pack']) {
        check(w => { w.jobs.baseline.steps.find(step => step.run?.includes(command)).run += '\nWrite-Host changed'; }, 1);
    }
    check(w => { w.env = { CXXFLAGS: '/Od' }; }, 1);
    check(w => { w.jobs.baseline['runs-on'] = 'another-runner'; }, 1);
});
