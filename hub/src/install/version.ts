/** Installer metadata is local bookkeeping, not proof of release authenticity. */
import { access, lstat, readFile, readdir, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join } from 'node:path';
import { parseWorkerPlatform } from './platform.ts';
import { windowsPathComponent } from './windows.ts';
import type { WorkerPlatform } from './platform.ts';

export const METADATA = '.simplex-worker-install.json';
export interface InstalledWorker {
    source: 'github';
    platform: WorkerPlatform;
    version: string;
    installedAt: string;
}

/** Accept the repository's stable three-component release convention only. */
export function normalizeVersion(value: string): string {
    const version = value.replace(/^v/, '');
    if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)) {
        throw new Error(`Invalid stable release version: ${value}; expected vMAJOR.MINOR.PATCH`);
    }
    return version;
}

/** BigInt avoids lexical ordering and precision loss in numeric components. */
export function compareVersions(left: string, right: string): number {
    const a = normalizeVersion(left).split('.').map(BigInt);
    const b = normalizeVersion(right).split('.').map(BigInt);
    for (let index = 0; index < 3; index++) {
        if (a[index]! < b[index]!) return -1;
        if (a[index]! > b[index]!) return 1;
    }
    return 0;
}

/** Unknown/manual or malformed metadata never implies ownership or a version. */
export async function readInstalled(directory: string): Promise<InstalledWorker | null> {
    try {
        const path = join(directory, METADATA);
        const stat = await lstat(path);
        if (!stat.isFile() || stat.size > 4096) return null;
        const value = JSON.parse(await readFile(path, 'utf8')) as InstalledWorker;
        if (value.source !== 'github' || typeof value.version !== 'string'
            || typeof value.installedAt !== 'string') return null;
        normalizeVersion(value.version);
        // Older installer versions could only install the standard package.
        const platform = value.platform === undefined ? 'linux-amd64-standard' : parseWorkerPlatform(value.platform);
        return { ...value, platform };
    } catch {
        return null;
    }
}

/** Required payload shared by fresh preparation and a current-version no-op. */
export async function validateTree(directory: string, platform: WorkerPlatform, expectedVersion?: string): Promise<void> {
    const windows = platform === 'windows-amd64';
    const executables = ['simplex', 'simplex_worker', 'simplex_manager'].map(name => `bin/${name}${windows ? '.exe' : ''}`);
    const platformFiles = platform === 'linux-amd64-bundled' ? [
        'bin/simplex_worker.bin', 'lib/ld-musl-x86_64.so.1',
        'share/certs/ca-certificates.crt', 'share/openssl/openssl.cnf',
    ] : windows ? ['bin/prompts/default.yaml', 'bin/prompts/operations/auto_compact.yaml',
        'bin/prompts/operations/auto_compact_continue.yaml', 'share/simplex/protocol/worker-protocol.json',
        'third_party_licenses/openssl/LICENSE', 'BUILD-INFO.json'] : [];
    for (const file of [
        ...executables, 'bin/config.example.yaml',
        'bin/prompts/operations/compact.yaml',
        'bin/schemas/process/skill.yaml', 'bin/schemas/process/run_command.yaml',
        'bin/schemas/process/spawn_process.yaml', 'bin/schemas/process/read_process.yaml',
        'bin/schemas/process/send_process.yaml', 'bin/schemas/process/poll_process.yaml',
        'LICENSE', 'README.md', ...platformFiles,
    ]) {
        const stat = await lstat(join(directory, file));
        if (!stat.isFile() || stat.size === 0) throw new Error(`Missing required worker file: ${file}`);
    }
    if (windows) {
        const buildPath = join(directory, 'BUILD-INFO.json');
        if ((await lstat(buildPath)).size > 1024 * 1024) throw new Error('Oversized Windows build information');
        const info = JSON.parse(await readFile(buildPath, 'utf8'));
        if (!info || info.configuration !== 'Release' || info.architecture !== 'x64' || info.compiler !== 'MSVC'
            || info.runtimeLibrary !== 'MultiThreadedDLL' || typeof info.version !== 'string'
            || (expectedVersion && info.version !== expectedVersion) || !Array.isArray(info.binaries)
            || !executables.every(name => info.binaries.includes(name))) throw new Error('Invalid Windows worker build information');
        for (const name of info.binaries) {
            if (typeof name !== 'string' || !/^bin\/(?:plugins\/(?:llm|tools|loop)\/)?[^/]+\.(?:exe|dll)$/i.test(name)
                || !name.split('/').every(windowsPathComponent)) throw new Error('Invalid Windows worker binary name');
            const file = await lstat(join(directory, name));
            if (!file.isFile() || !file.size) throw new Error(`Missing Windows worker binary: ${name}`);
        }
    }
    // Historical releases shipped coding_agent.yaml; new packages use default.yaml.
    // Only absence permits the legacy fallback, never a malformed new template.
    const prompt = await lstat(join(directory, 'bin/prompts/default.yaml')).catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return lstat(join(directory, 'bin/prompts/coding_agent.yaml'));
    });
    if (!prompt.isFile() || prompt.size === 0) {
        throw new Error('Missing required worker system prompt');
    }
    const platformExecutables = platform === 'linux-amd64-bundled'
        ? ['bin/simplex_worker.bin', 'lib/ld-musl-x86_64.so.1'] : [];
    for (const executable of windows ? [] : [...executables, ...platformExecutables]) {
        const path = join(directory, executable);
        if (((await lstat(path)).mode & 0o111) === 0) throw new Error(`Not executable: ${executable}`);
        await access(path, constants.X_OK);
    }
    for (const folder of [...(windows ? ['bin/plugins/tools', 'bin/plugins/loop'] : ['lib']), 'bin/plugins/llm', 'third_party_licenses']) {
        if (!(await lstat(join(directory, folder))).isDirectory()) {
            throw new Error(`Missing required worker directory: ${folder}`);
        }
    }
    if (platform === 'linux-amd64-bundled') {
        for (const library of ['libssl.so.3', 'libcrypto.so.3']) {
            const info = await stat(join(directory, 'lib', library));
            if (!info.isFile() || info.size === 0) throw new Error(`Missing bundled library: ${library}`);
        }
    }
    // At least one provider must be present; old releases need not contain Qwen.
    const plugins = await readdir(join(directory, 'bin/plugins/llm'));
    const providerName = windows ? /^libllm_.+\.dll$/i : /^libllm_.+\.so$/;
    const providers = plugins.filter(name => providerName.test(name));
    if (providers.length === 0) {
        throw new Error('Worker installation contains no model-provider plugin');
    }
    for (const provider of providers) {
        const info = await stat(join(directory, 'bin/plugins/llm', provider));
        if (!info.isFile() || info.size === 0) throw new Error(`Invalid model-provider plugin: ${provider}`);
    }
    if (!windows && (await readdir(join(directory, 'lib'))).length === 0) throw new Error('Worker runtime library directory is empty');
}

/** Independent authorization flags must not implicitly authorize each other. */
export function installationAction(installed: InstalledWorker | null, target: string,
    flags: { platform: WorkerPlatform; reinstall: boolean; allowDowngrade: boolean }): 'install' | 'current' {
    if (!installed) return 'install';
    const order = compareVersions(target, installed.version);
    if (order < 0 && !flags.allowDowngrade) {
        throw new Error(`Downgrade from ${installed.version} to ${target} requires --allow-downgrade`);
    }
    return order === 0 && installed.platform === flags.platform && !flags.reinstall ? 'current' : 'install';
}
