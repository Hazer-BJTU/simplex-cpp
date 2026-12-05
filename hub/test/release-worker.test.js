import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { after, test } from 'node:test';
import { parse } from 'yaml';
import { assembleWorkerAssets, validateWorkerAssets, workerArchives, ptcArchive } from '../../docker/worker-release-assets.mjs';

const directory = mkdtempSync(join(tmpdir(), 'simplex-gh-test-'));
after(() => rmSync(directory, { recursive: true, force: true }));
const digest = data => createHash('sha256').update(data).digest('hex');

function taggedCheckout(tag) {
    const cwd = mkdtempSync(join(directory, 'checkout-'));
    const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
        '-c', 'commit.gpgSign=false', '-c', 'tag.gpgSign=false', ...args], { cwd, encoding: 'utf8' }).trim();
    git('init', '-q');
    writeFileSync(join(cwd, 'worker-resource'), 'packaged content\n');
    git('add', 'worker-resource');
    git('commit', '-qm', 'tagged source');
    git('tag', '-a', tag, '-m', 'release');
    return { cwd, git, revision: git('rev-parse', 'HEAD') };
}

test('publish and recovery runners populate locked runtime dependencies before offline artifact validation', () => {
    const workflow = parse(readFileSync(new URL('../../.github/workflows/release-worker.yml', import.meta.url), 'utf8'));
    for (const job of ['publish-hub', 'recover']) {
        const steps = workflow.jobs[job].steps;
        const validation = steps.findIndex(step => step.run?.includes('scripts/check-release-package.mjs'));
        const preparation = steps.findIndex(step => /^npm ci\b/m.test(step.run ?? ''));
        assert.ok(preparation >= 0 && preparation < validation,
            `${job} must prepare its own dependency cache before validating the archive`);
        const step = steps[preparation];
        assert.equal(step['working-directory'], 'hub');
        assert.match(step.run, /--omit=dev\b/);
        assert.match(step.run, /--ignore-scripts\b/);
        assert.doesNotMatch(step.run, /--offline\b/);
    }
});

test('publish and recovery reject zero or multiple archives before invoking artifact validators', () => {
    const workflow = parse(readFileSync(new URL('../../.github/workflows/release-worker.yml', import.meta.url), 'utf8'));
    for (const job of ['publish-hub', 'recover']) {
        const steps = workflow.jobs[job].steps;
        const run = steps.find(step => step.run?.includes('scripts/publish-release.mjs')).run;
        const validator = run.indexOf('node scripts/check-release-package.mjs');
        assert.ok(validator > 0);
        const admission = run.slice(0, validator);
        const root = mkdtempSync(join(directory, `${job}-archives-`));
        mkdirSync(join(root, 'hub-release'));
        function admitted() {
            return spawnSync('bash', ['-e', '-c', admission + '\nprintf "%s" "${archive[0]}"'],
                { cwd: root, encoding: 'utf8', env: { ...process.env, TESTED_HUB_SHA256: digest('one') } });
        }
        assert.notEqual(admitted().status, 0, `${job}: empty glob must fail at admission`);
        writeFileSync(join(root, 'hub-release/one.tgz'), 'one');
        const single = admitted();
        assert.equal(single.status, 0);
        assert.equal(single.stdout.split('\n').at(-1), 'hub-release/one.tgz');
        if (job === 'publish-hub') {
            writeFileSync(join(root, 'hub-release/one.tgz'), 'different Hub');
            assert.notEqual(admitted().status, 0, 'publish must use the npm tarball approved during prepare');
            writeFileSync(join(root, 'hub-release/one.tgz'), 'one');
        }
        writeFileSync(join(root, 'hub-release/two.tgz'), 'two');
        assert.notEqual(admitted().status, 0, `${job}: ambiguous archive must fail at admission`);
    }
});

function run(script, env, cwd) {
    return new Promise(resolve => {
        const args = [script, env.MODE, env.ASSETS];
        if (env.MODE === 'prepare') args.push(env.HUB_DIR, env.WINDOWS_REPORT);
        const child = spawn(process.execPath, args, {
            cwd, env, stdio: ['ignore', 'pipe', 'pipe'],
        });
        let output = '';
        child.stdout.on('data', data => { output += data; });
        child.stderr.on('data', data => { output += data; });
        child.on('close', code => resolve({ code, output }));
    });
}

test('GitHub release can resume after draft, upload, and publication', async t => {
    const assets = join(directory, 'assets');
    const remote = join(directory, 'remote');
    const bin = join(directory, 'bin');
    mkdirSync(assets);
    mkdirSync(remote);
    mkdirSync(bin);
    const tag = 'v0.1.0';
    const workers = workerArchives(tag);
    const windows = workers[2];
    const archives = [...workers, ptcArchive(tag)];
    for (const name of archives) writeFileSync(join(assets, name), name);
    writeFileSync(join(assets, 'SHA256SUMS'), archives.map(name => `${digest(name)}  ${name}\n`).join(''));
    const hubDir = join(directory, 'hub');
    mkdirSync(hubDir);
    const hubFile = join(hubDir, 'hub.tgz');
    writeFileSync(hubFile, 'tested npm package');
    const reportFile = join(directory, 'windows-runtime.json');
    const { cwd, git, revision } = taggedCheckout(tag);
    const report = { archive: windows, sha256: digest(windows), hub: '0.1.0', hubSha256: digest('tested npm package'),
        sourceRevision: revision, verifierRevision: revision, packageRun: '123', cleanContainer: true,
        userPathVerified: true, trust: 'Windows ROOT' };
    const stateFile = join(directory, 'state.json');
    const gh = join(bin, 'gh');
    writeFileSync(gh, `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const stateFile = process.env.FAKE_GH_STATE;
const remote = process.env.FAKE_GH_REMOTE;
const args = process.argv.slice(2);
let state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile)) : null;
const command = args[1];
if (command === 'create') state = { tag_name: 'v0.1.0', draft: true, assets: [] };
else if (command === 'upload') {
    const name = path.basename(args[3]);
    fs.copyFileSync(args[3], path.join(remote, name));
    state.assets.push({ name });
} else if (command === 'download') {
    const name = args[args.indexOf('--pattern') + 1];
    const target = args[args.indexOf('--dir') + 1];
    fs.copyFileSync(path.join(remote, name), path.join(target, name));
} else if (command === 'edit') state.draft = false;
else process.exit(2);
fs.writeFileSync(stateFile, JSON.stringify(state));
`);
    chmodSync(gh, 0o755);
    let hiddenDraftPolls = 2;
    let hiddenAssetPolls = 2;
    const server = createServer((request, response) => {
        // GitHub's get-by-tag endpoint cannot see a draft release. The
        // release script must use the authenticated list instead.
        if (request.url !== '/repos/example/simplex/releases?per_page=100&page=1') {
            response.writeHead(404).end();
            return;
        }
        try {
            const state = JSON.parse(readFileSync(stateFile, 'utf8'));
            response.setHeader('Content-Type', 'application/json');
            if (hiddenDraftPolls > 0) {
                hiddenDraftPolls--;
                response.end('[]');
            } else {
                if (state.assets.length && hiddenAssetPolls > 0) {
                    hiddenAssetPolls--;
                    response.end(JSON.stringify([{ ...state, assets: [] }]));
                } else {
                    response.end(JSON.stringify([state]));
                }
            }
        } catch {
            response.setHeader('Content-Type', 'application/json');
            response.end('[]');
        }
    });
    await new Promise(done => server.listen(0, '127.0.0.1', done));
    t.after(() => new Promise(done => server.close(done)));
    const env = {
        ...process.env,
        GITHUB_REF_NAME: tag, GITHUB_SHA: revision, GITHUB_RUN_ID: '123', RELEASE_TAG: '',
        GITHUB_OUTPUT: join(directory, 'outputs'), HUB_DIR: hubDir, WINDOWS_REPORT: reportFile,
        GITHUB_REPOSITORY: 'example/simplex',
        GITHUB_API_URL: `http://127.0.0.1:${server.address().port}`,
        GH_TOKEN: 'test-token',
        FAKE_GH_STATE: stateFile,
        FAKE_GH_REMOTE: remote,
        PATH: `${bin}:${process.env.PATH}`,
        ASSETS: assets,
    };
    const script = fileURLToPath(new URL('../../docker/release-worker.mjs', import.meta.url));
    for (const change of [{ sha256: digest('other worker') }, { hubSha256: digest('other Hub') },
        { sourceRevision: 'b'.repeat(40) }, { packageRun: '124' }, { cleanContainer: false }]) {
        writeFileSync(reportFile, JSON.stringify({ ...report, ...change }));
        const rejected = await run(script, { ...env, MODE: 'prepare' });
        assert.notEqual(rejected.code, 0, rejected.output);
        assert.match(rejected.output, /differs from|acceptance report/);
        assert.equal(existsSync(stateFile), false, 'invalid inputs must fail before drafting the release');
    }
    writeFileSync(reportFile, JSON.stringify(report));
    assert.equal((await run(script, { ...env, MODE: 'prepare' })).code, 0);
    assert.equal(readFileSync(env.GITHUB_OUTPUT, 'utf8').trim(), 'hub_sha256=' + report.hubSha256);
    // Simulate an interrupted asset upload on the draft.
    const interrupted = JSON.parse(readFileSync(stateFile));
    interrupted.assets = interrupted.assets.filter(asset => asset.name !== windows);
    rmSync(join(remote, windows));
    writeFileSync(stateFile, JSON.stringify(interrupted));
    git('commit', '--allow-empty', '-qm', 'recovery runner');
    const recovery = { ...env, GITHUB_REF_NAME: 'main', GITHUB_SHA: git('rev-parse', 'HEAD'), GITHUB_RUN_ID: '456',
        RELEASE_TAG: tag, SOURCE_RUN_ID: '123', MODE: 'prepare' };
    const wrongRun = await run(script, { ...recovery, SOURCE_RUN_ID: '456' }, cwd);
    assert.match(wrongRun.output, /acceptance report does not match/);
    assert.equal(existsSync(join(remote, windows)), false);
    const restored = await run(script, recovery, cwd);
    assert.equal(restored.code, 0, restored.output);
    assert.equal((await run(script, { ...env, MODE: 'finalize' })).code, 0);
    assert.equal((await run(script, { ...env, MODE: 'finalize' })).code, 0);
    assert.equal(JSON.parse(readFileSync(stateFile)).draft, false);
    assert.equal(JSON.parse(readFileSync(stateFile)).assets.length, 5);
    assert.equal(readFileSync(join(remote, windows), 'utf8'), windows);
    writeFileSync(join(remote, windows), 'corrupted');
    const result = await run(script, { ...env, MODE: 'prepare' });
    assert.notEqual(result.code, 0);
    assert.match(result.output, /Existing release asset differs/);
});

test('release assembly waits for the tested Windows worker and the exact npm package built for the tag', () => {
    const workflow = parse(readFileSync(new URL('../../.github/workflows/release-worker.yml', import.meta.url), 'utf8'));
    assert.equal(workflow.jobs.musl.uses, './.github/workflows/musl-portable.yml');
    assert.equal(workflow.jobs.musl.needs, 'validate-tag');
    const builder = workflow.jobs['windows-worker'];
    assert.equal(builder.needs, 'validate-tag');
    assert.equal(builder['runs-on'], 'windows-2025');
    assert.deepEqual(builder.steps.find(step => step.uses === './.github/actions/windows-worker-package').with,
        { configurations: 'Release' });
    const runtime = workflow.jobs['windows-installed-runtime'];
    assert.deepEqual(runtime.needs, ['windows-worker', 'build-hub']);
    assert.deepEqual(runtime.steps.find(step => step.uses === './.github/actions/windows-installed-runtime').with, {
        'hub-artifact': 'hub-release-package', 'source-run': '${{ github.run_id }}', 'source-revision': '${{ github.sha }}',
    });
    assert.deepEqual(workflow.jobs['assemble-worker-assets'].needs, ['target-test', 'musl', 'build-ptc', 'windows-installed-runtime']);
    assert.equal(workflow.jobs['assemble-worker-assets'].if, undefined);
    assert.equal(workflow.jobs.musl['continue-on-error'], undefined);
    assert.deepEqual(workflow.jobs['prepare-release'].needs, ['assemble-worker-assets', 'build-hub']);
    for (const job of ['prepare-release', 'recover']) {
        const downloads = workflow.jobs[job].steps.filter(step => step.uses?.startsWith('actions/download-artifact@'));
        assert.deepEqual(downloads.map(step => step.with.name).sort(),
            ['hub-release-package', 'windows-installed-runtime-evidence', 'worker-release-assets']);
        for (const step of downloads) assert.equal(step.with['run-id'],
            job === 'recover' ? '${{ inputs.source_run_id }}' : undefined);
        assert.ok(workflow.jobs[job].steps.some(step =>
            step.run?.includes('release-worker.mjs prepare worker-release hub/hub-release windows-acceptance/windows-runtime.json')));
    }
});

test('the shared Server Core action downloads both artifacts from the selected producer run', () => {
    const file = new URL('../../.github/actions/windows-installed-runtime/action.yml', import.meta.url);
    const steps = parse(readFileSync(file, 'utf8')).runs.steps;
    const downloads = steps.filter(step => step.uses?.startsWith('actions/download-artifact@'));
    assert.deepEqual(downloads.map(step => step.with.name), ['windows-x64-worker', '${{ inputs.hub-artifact }}']);
    for (const step of downloads) assert.equal(step.with['run-id'], '${{ inputs.source-run }}');
    const acceptance = steps.find(step => step.run?.includes('check_clean_runtime.ps1'));
    assert.equal(acceptance.env.SIMPLEX_RUNTIME_SOURCE_REVISION, '${{ inputs.source-revision }}');
    assert.equal(acceptance.env.SIMPLEX_RUNTIME_SOURCE_RUN, '${{ inputs.source-run }}');
    assert.equal(steps.find(step => step.uses?.startsWith('actions/upload-artifact@')).with.name,
        'windows-installed-runtime-evidence');
});

test('assembly excludes test payloads and rejects corrupted, missing or stale release assets', async () => {
    const root = mkdtempSync(join(directory, 'assembly-'));
    const glibc = join(root, 'glibc');
    const musl = join(root, 'musl');
    const windows = join(root, 'windows');
    const output = join(root, 'output');
    const ptc = join(root, 'ptc');
    mkdirSync(ptc);
    mkdirSync(glibc);
    mkdirSync(musl);
    mkdirSync(windows);
    const tag = 'v0.1.0';
    const [glibcName, muslName, windowsName] = workerArchives(tag);
    const ptcName = ptcArchive(tag);
    for (const [input, name, manifest] of [
        [glibc, glibcName, 'SHA256SUMS'], [musl, muslName, muslName + '.sha256'],
        [windows, windowsName, 'SHA256SUMS'], [ptc, ptcName, ptcName + '.sha256'],
    ]) {
        writeFileSync(join(input, name), name);
        writeFileSync(join(input, manifest),
            `${createHash('sha256').update(name).digest('hex')}  ${name}\n`);
    }
    writeFileSync(join(musl, 'musl-test-support.tar.gz'), 'not distributable');
    writeFileSync(join(musl, 'musl-launch-probe'), 'not distributable');
    const assemble = destination => assembleWorkerAssets(glibc, musl, windows, ptc, destination, tag);
    await assemble(output);
    assert.deepEqual(readdirSync(output).sort(), ['SHA256SUMS', glibcName, muslName, windowsName, ptcName].sort());
    await validateWorkerAssets(output, tag);
    await assert.rejects(assemble(output), /EEXIST/);
    await assert.rejects(validateWorkerAssets(output, 'v0.1.1'), /Expected exactly/);
    writeFileSync(join(output, 'probe'), 'unexpected');
    await assert.rejects(validateWorkerAssets(output, tag), /Expected exactly/);
    rmSync(join(output, 'probe'));
    writeFileSync(join(output, muslName), 'corrupted');
    await assert.rejects(validateWorkerAssets(output, tag), /Checksum mismatch/);
    rmSync(join(output, muslName));
    await assert.rejects(validateWorkerAssets(output, tag), /Expected exactly/);
    writeFileSync(join(musl, muslName), 'corrupted');
    await assert.rejects(assemble(join(root, 'bad')), /Checksum mismatch/);
    writeFileSync(join(musl, muslName), muslName);
    writeFileSync(join(ptc, ptcName), 'corrupted source');
    await assert.rejects(assemble(join(root, 'bad-source')), /Checksum mismatch/);
    rmSync(join(ptc, ptcName));
    await assert.rejects(assemble(join(root, 'missing-source')), /ENOENT/);
    writeFileSync(join(ptc, ptcName), ptcName);
    writeFileSync(join(windows, windowsName), 'corrupted Windows worker');
    await assert.rejects(assemble(join(root, 'bad-windows')), /Checksum mismatch/);
    rmSync(join(windows, windowsName));
    await assert.rejects(assemble(join(root, 'missing-windows')), /ENOENT/);
});

test('recovery requires successful original Windows acceptance and release assembly', async t => {
    const tag = 'v' + readFileSync(new URL('../../VERSION', import.meta.url), 'utf8').trim();
    const { cwd, git, revision } = taggedCheckout(tag);
    const jobs = ['validate-tag', 'build', 'build-hub', 'windows-worker', 'windows-installed-runtime', 'target-test (ubuntu:22.04)',
        'target-test (almalinux:9)'].map(name => ({ name, conclusion: 'success' }));
    let assembly;
    const server = createServer((request, response) => {
        response.setHeader('Content-Type', 'application/json');
        response.end(JSON.stringify(request.url.includes('/jobs?')
            ? { jobs: assembly ? [...jobs, assembly] : jobs }
            : { event: 'push', head_branch: tag, head_sha: revision,
                path: '.github/workflows/release-worker.yml', status: 'completed' }));
    });
    await new Promise(done => server.listen(0, '127.0.0.1', done));
    t.after(() => new Promise(done => server.close(done)));
    const env = { ...process.env, RELEASE_TAG: tag, SOURCE_RUN_ID: '123',
        GITHUB_REPOSITORY: 'example/simplex', GH_TOKEN: 'fake',
        GITHUB_API_URL: `http://127.0.0.1:${server.address().port}`,
        MODE: '', ASSETS: '' };
    const script = fileURLToPath(new URL('../../docker/verify-release-recovery.mjs', import.meta.url));
    const check = () => run(script, env, cwd);
    assert.match((await check()).output, /missing passing jobs: assemble-worker-assets/);
    assembly = { name: 'assemble-worker-assets', conclusion: 'failure' };
    assert.match((await check()).output, /assemble-worker-assets did not pass/);
    assembly.conclusion = 'success';
    const runtime = jobs.find(job => job.name === 'windows-installed-runtime');
    runtime.conclusion = 'skipped';
    assert.match((await check()).output, /windows-installed-runtime did not pass/);
    jobs.splice(jobs.indexOf(runtime), 1);
    assert.match((await check()).output, /missing passing jobs: windows-installed-runtime/);
    jobs.push({ ...runtime, conclusion: 'success' });
    const result = await check();
    assert.equal(result.code, 0, result.output);
    mkdirSync(join(cwd, 'docker'));
    renameSync(join(cwd, 'worker-resource'), join(cwd, 'docker/release-worker.mjs'));
    git('add', '-A');
    git('commit', '-qm', 'move a tagged input into the release scripts');
    assert.match(git('diff', '-M', '--name-status', tag, 'HEAD'), /^R100\s/);
    assert.match((await check()).output, /Application changed since .*worker-resource/);
});

test('PTC source is tested after extraction before entering the release/recovery artifact', () => {
    const workflow = parse(readFileSync(new URL('../../.github/workflows/release-worker.yml', import.meta.url), 'utf8'));
    const job = workflow.jobs['build-ptc'];
    assert.equal(job.needs, 'validate-tag');
    const scripts = job.steps.map(step => step.run ?? '').join('\n');
    assert.match(scripts, /package_source\.py/);
    assert.match(scripts, /tar -xzf ptc-release/);
    assert.match(scripts, /cd "ptc-extracted\/simplex-ptc-/);
    assert.match(scripts, /uv sync --locked --no-dev/);
    assert.match(scripts, /uv run --locked pytest/);
    assert.ok(workflow.jobs['assemble-worker-assets'].steps.some(step =>
        step.with?.name === 'ptc-source-release-assets'));
});
