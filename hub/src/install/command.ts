/** Standalone worker installer; does not load Hub configuration or start listeners. */
import { homedir } from 'node:os';
import { join } from 'node:path';
import { mkdir, readdir } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { prepareArchive } from './archive.ts';
import { pathCommand, bashQuote, updateBashrc } from './bashrc.ts';
import { acquireLock, atomicWrite, exists } from './files.ts';
import { smokeCheck, validateHost } from './host.ts';
import { resolveRelease } from './source.ts';
import type { Fetch, WorkerRelease } from './source.ts';
import { WORKER_PLATFORMS, parseWorkerPlatform } from './platform.ts';
import type { WorkerPlatform } from './platform.ts';
import { destinationPath, InstallationTransaction } from './transaction.ts';
import { METADATA, installationAction, normalizeVersion, readInstalled, validateTree } from './version.ts';
import { powershellQuote, windowsInstall, windowsPathCommand } from './windows.ts';

export const INSTALL_USAGE = `Usage: simplex-hub install-worker --platform <tag> [options]

Download and install a worker on this host without starting the Hub.

Worker archives must ship the adjacent manager executable.

Options:
  --platform <tag>        required package platform (see supported tags below)
  --source <source>       release source (default: github; only github is supported)
  --version <vX.Y.Z>      published stable version (default: latest stable release)
  --directory <dir>       installation root (default: ~/.simplex/worker)
  --update-path           add worker bin to the Windows user PATH or the managed Bash PATH block
  --no-update-path        skip persistent PATH changes
  --reinstall             replace a current installation after validating the release
  --allow-downgrade       authorize an older known version
  --overwrite             authorize replacement of an unknown non-empty directory
  -h, --help              show this message

Supported GitHub platforms:
${Object.entries(WORKER_PLATFORMS).map(([name, entry]) => `  ${name}
    ${entry.description}`).join('\n')}

The Linux platforms require Bash and util-linux flock. Bundled also requires the coreutils dirname and readlink utilities.
Standard requires the glibc ldd utility; bundled uses its own loader for validation.
Downloads honor HTTP_PROXY/HTTPS_PROXY/NO_PROXY (lowercase variants take precedence).
Replacement removes custom/stale files inside the installation root.
Stop workers using this installation before replacing it. Keep session data elsewhere.
PATH changes apply to new shells; restart the Hub from an updated shell.
Standard directories containing ":" need an absolute command instead of PATH.
Bundled installation directories cannot contain ":" (loader search-path separator).
Downloads install executable code/plugins. SHA256 detects corruption, not publisher identity.
`;

export interface InstallOptions {
    source: string;
    platform?: WorkerPlatform;
    version?: string;
    directory: string;
    updatePath?: boolean;
    reinstall: boolean;
    allowDowngrade: boolean;
    overwrite: boolean;
    help: boolean;
}

/** Installation decisions have distinct flags; unknown server flags are rejected. */
export function parseInstallArguments(argv: string[], home = homedir()): InstallOptions {
    const options: InstallOptions = { source: 'github', directory: join(home, '.simplex/worker'),
        reinstall: false, allowDowngrade: false, overwrite: false, help: false };
    for (let index = 0; index < argv.length; index++) {
        const argument = argv[index];
        switch (argument) {
            case '--source': case '--platform': case '--version': case '--directory': {
                const value = argv[++index];
                if (!value || value.startsWith('--')) throw new Error(`${argument} requires a value`);
                if (argument === '--source') options.source = value;
                else if (argument === '--platform') {
                    if (options.platform !== undefined) throw new Error('--platform must be specified once');
                    options.platform = parseWorkerPlatform(value);
                }
                else if (argument === '--version') options.version = normalizeVersion(value);
                else options.directory = value;
                break;
            }
            case '--update-path': case '--no-update-path': {
                const value = argument === '--update-path';
                if (options.updatePath !== undefined && options.updatePath !== value) {
                    throw new Error('--update-path and --no-update-path cannot be combined');
                }
                options.updatePath = value;
                break;
            }
            case '--reinstall': options.reinstall = true; break;
            case '--allow-downgrade': options.allowDowngrade = true; break;
            case '--overwrite': options.overwrite = true; break;
            case '-h': case '--help': options.help = true; break;
            default: throw new Error(`Unknown install-worker option: ${argument}`);
        }
    }
    if (options.source !== 'github') throw new Error(`Unsupported source: ${options.source}; only github is supported`);
    if (!options.help && !options.platform) throw new Error('--platform is required; use install-worker --help for supported tags');
    return options;
}

/** EOF and cancellation resolve as a declined prompt, without waiting indefinitely. */
export function confirmPath(input: Readable, output: Writable, signal?: AbortSignal, windows = false): Promise<boolean> {
    return new Promise(resolve => {
        const reader = createInterface({ input, output, terminal: false });
        let settled = false;
        const finish = (accepted: boolean) => {
            if (settled) return;
            settled = true;
            signal?.removeEventListener('abort', abort);
            reader.close();
            resolve(accepted);
        };
        const abort = () => finish(false);
        reader.once('close', () => finish(false));
        reader.once('SIGINT', abort);
        reader.once('line', answer => finish(/^(y|yes)$/i.test(answer.trim())));
        signal?.addEventListener('abort', abort, { once: true });
        output.write(windows ? 'Add the worker bin directory to your Windows user PATH? [y/N] '
            : 'Update the managed worker PATH block in ~/.bashrc? [y/N] ');
        if (signal?.aborted || input.readableEnded || input.destroyed) finish(false);
    });
}

/** Explicit dependencies keep orchestration testable using fixture archives and isolated homes. */
export interface InstallDependencies {
    home?: string;
    fetcher?: Fetch;
    checkHost?: (platform: WorkerPlatform) => Promise<void>;
    checkStartup?: (directory: string, platform: WorkerPlatform) => Promise<void>;
    release?: (source: string, platform: WorkerPlatform, version?: string) => Promise<WorkerRelease>;
    input?: Readable;
    output?: Writable;
    interactive?: boolean;
    signal?: AbortSignal;
    /** Narrow filesystem seam for cleanup failure testing; publication/recovery use real filesystem operations. */
    removeObsolete?: (path: string) => Promise<void>;
}

/** PATH failure returns a failure code but never rolls back a successful worker installation. */
export async function installWorker(argv: string[], dependencies: InstallDependencies = {}): Promise<number> {
    const home = dependencies.home ?? homedir();
    const output = dependencies.output ?? process.stdout;
    const print = (message: string) => output.write(`${message}\n`);
    const options = parseInstallArguments(argv, home);
    if (options.help) { output.write(INSTALL_USAGE); return 0; }
    const platform = options.platform!; // parseInstallArguments requires it unless help was requested.
    const windows = platform === 'windows-amd64';
    await (dependencies.checkHost ?? validateHost)(platform);
    dependencies.signal?.throwIfAborted();
    const destination = await destinationPath(options.directory, home);
    if (platform === 'linux-amd64-bundled' && destination.includes(':')) {
        throw new Error('Bundled installation directory cannot contain ":" (loader search-path separator)');
    }
    const release = await (dependencies.release ?? ((source, target, version) =>
        resolveRelease(source, target, version, dependencies.fetcher, dependencies.signal)))(options.source, platform, options.version);
    if (release.platform !== platform) throw new Error('Resolved release does not match the requested platform');
    const transaction = new InstallationTransaction(destination,
        message => print(`Warning: ${message}`), dependencies.removeObsolete);
    await transaction.open();
    try {
        const installed = await readInstalled(destination);
        print(`Source: github; platform: ${platform}; installed: ${installed?.version ?? 'unknown/not installed'} (${installed?.platform ?? 'unknown'}); target: ${release.version}`);
        print(`Directory: ${destination}`);
        const { reinstall, allowDowngrade } = options;
        const action = installationAction(installed, release.version, { platform, reinstall, allowDowngrade });
        const nonempty = await exists(destination) && (await readdir(destination)).length > 0;
        if (!installed && nonempty && !options.overwrite) {
            throw new Error('Unknown non-empty installation directory; replacement requires --overwrite (custom files will be removed)');
        }
        dependencies.signal?.throwIfAborted();
        if (action === 'current') {
            try { await validateTree(destination, platform, release.version); }
            catch (error) { throw new Error(`Current installation is incomplete; use --reinstall: ${(error as Error).message}`); }
            print(`Worker ${release.version} is already current; no replacement needed.`);
        } else {
            print('Preparing the complete release; stop workers using this installation before replacement.');
            await mkdir(transaction.preparation, { mode: 0o700 });
            const tree = await prepareArchive(release, transaction.preparation, dependencies.fetcher, dependencies.signal);
            const verifyStartup = (directory: string) => (dependencies.checkStartup ?? smokeCheck)(directory, platform);
            if (!windows) await verifyStartup(tree);
            await atomicWrite(join(tree, METADATA), `${JSON.stringify({ source: 'github', platform, version: release.version,
                installedAt: new Date().toISOString() }, null, 2)}\n`);
            dependencies.signal?.throwIfAborted();
            // Once publication begins, finish it or roll it back before honoring cancellation.
            // The Windows loader resolves implicit DLL imports next to the
            // executable. Probe the real path while rollback is still possible;
            // the much deeper extraction path can exceed the loader's limit.
            await transaction.replace(tree, undefined, windows ? verifyStartup : undefined);
            print(`Installed worker ${release.version} successfully.`);
        }
    } finally {
        await transaction.close();
    }
    const interactive = dependencies.interactive ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
    const update = dependencies.signal?.aborted ? false : options.updatePath ?? (interactive && !destination.includes(windows ? ';' : ':')
        ? await confirmPath(dependencies.input ?? process.stdin, output, dependencies.signal, windows) : false);
    let code = dependencies.signal?.aborted ? 130 : 0;
    if (update) {
        try {
            if (windows) {
                windowsPathCommand(destination);
                const unlock = await acquireLock(join(home, '.simplex-hub-path.lock'));
                try { await windowsInstall('UpdatePath', join(destination, 'bin')); }
                finally { await unlock(); }
                print('Worker bin is on your Windows user PATH. Open a new terminal, then restart the Hub.');
            } else {
                await updateBashrc(home, destination);
                print('PATH block updated in ~/.bashrc. Open a new Bash shell (or source ~/.bashrc), then restart the Hub.');
            }
        } catch (error) {
            print(`Worker is installed, but PATH update failed: ${(error as Error).message}`);
            code = 1;
        }
    } else print(windows ? 'Windows user PATH update skipped.' : '~/.bashrc was not changed. Existing shells and running Hubs keep their current PATH.');
    try {
        print(`Manual PATH: ${windows ? windowsPathCommand(destination) : pathCommand(destination)}`);
    } catch (error) {
        print(`PATH not available for this directory: ${(error as Error).message}`);
    }
    const router = join(destination, windows ? 'bin/simplex.exe' : 'bin/simplex');
    print(`Verify: ${windows ? '& ' + powershellQuote(router) : bashQuote(router)} run --help`);
    print(`Without PATH changes, use ${router} as management.executable in your saved local launch configuration (launcher.command[0] for a legacy command profile).`);
    return code;
}

/** SIGINT/SIGTERM abort preparation/prompts; publication remains a lifetime fence. */
export async function runInstallCommand(argv: string[]): Promise<number> {
    const controller = new AbortController();
    const interrupt = () => controller.abort(new Error('Worker installation cancelled'));
    process.on('SIGINT', interrupt);
    process.on('SIGTERM', interrupt);
    try { return await installWorker(argv, { signal: controller.signal }); }
    finally {
        process.off('SIGINT', interrupt);
        process.off('SIGTERM', interrupt);
    }
}
