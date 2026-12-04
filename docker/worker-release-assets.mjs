#!/usr/bin/env node
/** Assemble tested runtime variants without publishing validation-only files. */
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export function workerArchives(tag) {
    if (!/^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(tag ?? '')) {
        throw new Error('Expected a stable version tag');
    }
    return ['linux-x86_64-glibc2.34', 'linux-x86_64-musl', 'windows-x86_64-msvc']
        .map(platform => `simplex-worker-${tag}-${platform}.tar.gz`);
}

/** Source interpreter asset shares the release tag, not Python package metadata. */
export function ptcArchive(tag) {
    workerArchives(tag); // Apply the same tag validation to all asset names.
    return `simplex-ptc-${tag}-source.tar.gz`;
}

async function regularFile(path) {
    if (!(await lstat(path)).isFile()) throw new Error(`Not a regular release file: ${path}`);
}

async function sha256(file) {
    await regularFile(file);
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(file)) hash.update(chunk);
    return hash.digest('hex');
}

/** Check an exact manifest before interpreting filenames or copying bytes. */
async function verifyManifest(directory, manifest, expected) {
    await regularFile(join(directory, manifest));
    const lines = (await readFile(join(directory, manifest), 'utf8')).trim().split('\n');
    const entries = lines.map(line => /^([a-f0-9]{64})  ([^\r\n]+)$/.exec(line));
    const names = entries.map(entry => entry?.[2]).sort();
    if (JSON.stringify(names) !== JSON.stringify([...expected].sort())) {
        throw new Error(`${manifest} must identify exactly the expected release archives`);
    }
    for (const [, digest, name] of entries) {
        if (await sha256(join(directory, name)) !== digest) throw new Error(`Checksum mismatch: ${name}`);
    }
    return lines;
}

/** Require all three worker variants, the PTC source archive and one shared manifest. */
export async function validateWorkerAssets(directory, tag) {
    const archives = [...workerArchives(tag), ptcArchive(tag)];
    const names = [...archives, 'SHA256SUMS'];
    if (JSON.stringify((await readdir(directory)).sort()) !== JSON.stringify([...names].sort())) {
        throw new Error('Expected exactly the glibc, musl, Windows and PTC source archives plus SHA256SUMS');
    }
    await verifyManifest(directory, 'SHA256SUMS', archives);
    return names;
}

/** Bind both files about to be published to the clean-host check from the original tag run. */
export async function verifyWindowsRuntime(directory, hubDirectory, reportFile, tag, revision, runId) {
    const [, , windowsName] = workerArchives(tag);
    await regularFile(reportFile);
    const report = JSON.parse(await readFile(reportFile, 'utf8'));
    if (!revision || !runId || report.sourceRevision !== revision || report.verifierRevision !== revision ||
        report.packageRun !== runId || report.archive !== windowsName || report.hub !== tag.slice(1) ||
        report.cleanContainer !== true || report.userPathVerified !== true || report.trust !== 'Windows ROOT') {
        throw new Error('Windows acceptance report does not match the release tag, run or clean host');
    }
    const tarballs = (await readdir(hubDirectory)).filter(name => name.endsWith('.tgz'));
    if (tarballs.length !== 1) throw new Error('Expected one tested Hub npm tarball');
    if (await sha256(join(directory, windowsName)) !== report.sha256) {
        throw new Error('Windows worker differs from the archive tested on Server Core');
    }
    if (await sha256(join(hubDirectory, tarballs[0])) !== report.hubSha256) {
        throw new Error('Hub npm tarball differs from the package tested on Server Core');
    }
    return report.hubSha256;
}

export async function assembleWorkerAssets(glibc, musl, windows, ptc, output, tag) {
    const [glibcName, muslName, windowsName] = workerArchives(tag);
    const glibcLines = await verifyManifest(glibc, 'SHA256SUMS', [glibcName]);
    const muslLines = await verifyManifest(musl, `${muslName}.sha256`, [muslName]);
    const windowsLines = await verifyManifest(windows, 'SHA256SUMS', [windowsName]);
    const ptcName = ptcArchive(tag);
    const ptcLines = await verifyManifest(ptc, `${ptcName}.sha256`, [ptcName]);
    // Refuse an existing output directory: stale artifacts must never survive
    // assembly. Inputs stay untouched for target tests and release recovery.
    await mkdir(output);
    await copyFile(join(glibc, glibcName), join(output, glibcName));
    await copyFile(join(musl, muslName), join(output, muslName));
    await copyFile(join(windows, windowsName), join(output, windowsName));
    await copyFile(join(ptc, ptcName), join(output, ptcName));
    await writeFile(join(output, 'SHA256SUMS'), [...glibcLines, ...muslLines, ...windowsLines, ...ptcLines].join('\n') + '\n');
    await validateWorkerAssets(output, tag);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
    const args = process.argv.slice(2);
    if (args.length !== 5) throw new Error('Usage: worker-release-assets.mjs GLIBC_DIR MUSL_DIR WINDOWS_DIR PTC_DIR OUTPUT_DIR');
    await assembleWorkerAssets(...args.map(path => resolve(path)), process.env.GITHUB_REF_NAME);
}
