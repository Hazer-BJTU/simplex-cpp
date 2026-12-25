/** Private, ephemeral PNGs. Worker paths are only ever rendered, never opened here. */
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, readdirSync, renameSync, rmdirSync, unlinkSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { dirname, join, win32, type posix } from 'node:path';
import { qualifiedWindowsPath } from '../config.ts';
import type { HubConfig } from '../config.ts';
import { sessionLaunch } from '../configurations/session.ts';
import type { LaunchDocument } from '../configurations/store.ts';
import type { ManagementTarget } from '../launch/managed-launcher.ts';
import { targetPaths } from '../launch/management.ts';
import { readManagedSession } from '../launch/managed-sessions.ts';
import { privateDirectory } from '../subagents/storage.ts';
import { ToolFailure } from '../worker/tool-context.ts';

export function screenshotRoot(config: HubConfig): string {
    return config.computerUse.screenshots.directory || join(config.dataDir, 'cache', 'screenshots');
}

interface WorkerDirectory { root: string; paths: typeof posix }

/** Use the bound target for both preflight and delivery. The launch file
 * supplies the shared-folder mapping even after the worker is bound. */
export function screenshotMapping(config: HubConfig, launch: LaunchDocument | undefined,
    target: ManagementTarget | undefined = launch?.management?.target): WorkerDirectory | null {
    const paths = targetPaths(target ?? { kind: 'local' });
    if (launch?.computerUse) {
        const root = launch.computerUse.screenshotDirectory;
        const absolute = paths === win32 ? qualifiedWindowsPath(root) : paths.isAbsolute(root);
        return absolute ? { root, paths } : null;
    }
    const local = target ? target.kind === 'local' : (launch?.launcher ?? config.launcher).kind === 'simplex-worker';
    return local ? { root: screenshotRoot(config), paths } : null;
}

export function workerDirectory(config: HubConfig, id: string): WorkerDirectory {
    const mapping = screenshotMapping(config, sessionLaunch(config, id)?.launch, readManagedSession(config, id)?.launcher.target);
    if (!mapping) {
        throw new ToolFailure('screenshot_directory_unavailable',
            'configure the shared screenshot directory in the launch profile');
    }
    return mapping;
}

function removeEmpty(path: string): void {
    try { rmdirSync(path); }
    catch (error) {
        if (!['ENOENT', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    }
}

/** Failed unlinks still occupy cache capacity after the run has released the desktop. */
export class ScreenshotCleanup {
    private readonly pending = new Map<string, number>();
    private retained = 0;

    get bytes(): number { return this.retained; }
    get count(): number { return this.pending.size; }

    remove(path: string, bytes: number): void {
        const directory = dirname(path);
        try {
            privateDirectory(directory);
            unlinkSync(path);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
                if (!this.pending.has(path)) {
                    this.pending.set(path, bytes);
                    this.retained += bytes;
                }
                return;
            }
        }
        if (this.pending.delete(path)) {
            this.retained -= bytes;
            try {
                removeEmpty(directory);
                removeEmpty(dirname(directory));
            } catch { /* The private image is gone. Startup also sweeps empty folders. */ }
        }
    }

    retry(): void {
        for (const [path, bytes] of this.pending) this.remove(path, bytes);
    }
}

/** A Hub restart invalidates every frame. Only remove our exact, generated names. */
export function clearOrphans(root: string, cleanup: ScreenshotCleanup): void {
    privateDirectory(root, true);
    for (const session of readdirSync(root, { withFileTypes: true })) {
        if (!session.isDirectory() || !/^session-[0-9a-f]{32}$/.test(session.name)) continue;
        const directory = join(root, session.name);
        privateDirectory(directory);
        for (const run of readdirSync(directory, { withFileTypes: true })) {
            if (!run.isDirectory() || !/^run-[0-9a-f-]{36}$/.test(run.name)) continue;
            const path = join(directory, run.name);
            privateDirectory(path);
            for (const file of readdirSync(path, { withFileTypes: true })) {
                if (file.isFile() && /^frame-[0-9a-f-]{36}\.png(?:\.tmp)?$/.test(file.name)) {
                    const orphan = join(path, file.name);
                    cleanup.remove(orphan, lstatSync(orphan).size);
                }
            }
            removeEmpty(path);
        }
        removeEmpty(directory);
    }
}

/** One immutable run folder. Raw session/run strings never become path components. */
export class Screenshots {
    private readonly limits: HubConfig['computerUse']['screenshots'];
    private readonly parent: string;
    private readonly directory: string;
    private readonly target: (name: string) => string;
    private readonly cleanup: ScreenshotCleanup;
    private files: { path: string; bytes: number; expires: number }[] = [];
    private bytes = 0;

    constructor(config: HubConfig, session: string, worker: WorkerDirectory, cleanup: ScreenshotCleanup) {
        this.cleanup = cleanup;
        this.limits = config.computerUse.screenshots;
        const scope = 'session-' + createHash('sha256').update(session).digest('hex').slice(0, 32);
        const run = 'run-' + randomUUID();
        this.parent = join(screenshotRoot(config), scope);
        this.directory = join(this.parent, run);
        this.target = name => worker.paths.join(worker.root, scope, run, name);
    }

    prune(reserve = 0, count = 1): boolean {
        const now = Date.now();
        const full = () => this.bytes + this.cleanup.bytes + reserve > this.limits.maxBytes
            || this.files.length + this.cleanup.count + count > this.limits.maxFrames;
        while (this.files.length && (this.files[0]!.expires <= now || (reserve && full()))) {
            const file = this.files.shift()!;
            this.cleanup.remove(file.path, file.bytes);
            this.bytes -= file.bytes;
        }
        if (reserve > 0 && Number.isFinite(reserve) && full()) {
            throw new ToolFailure('screenshot_cache_full', 'waiting for previous screenshot cleanup');
        }
        return this.files.length > 0;
    }

    /** Reserve every view together so no path in a new reply can evict a sibling. */
    async publish(pngs: Buffer[], validate: () => void): Promise<{ id: string; paths: string[] }> {
        const bytes = pngs.reduce((n, png) => n + png.length, 0);
        if (bytes > this.limits.maxBytes || pngs.length > this.limits.maxFrames) {
            throw new ToolFailure('capture_too_large', 'screenshot exceeds cache size limit');
        }
        this.prune(bytes, pngs.length);
        privateDirectory(this.directory, true);
        const written = [];
        try {
            for (const png of pngs) {
                validate();
                written.push(await this.write(png, validate));
            }
            validate();
        } catch (error) {
            for (const file of written) this.cleanup.remove(file.path, file.bytes);
            throw error;
        }
        const expires = Date.now() + 1000 * this.limits.ttlSeconds;
        for (const { path, bytes } of written) this.files.push({ path, bytes, expires });
        this.bytes += bytes;
        return { id: written[0]!.id, paths: written.map(file => this.target(file.id + '.png')) };
    }

    private async write(png: Buffer, validate: () => void) {
        const id = 'frame-' + randomUUID();
        const name = id + '.png';
        const file = join(this.directory, name);
        const temporary = file + '.tmp';
        try {
            await writeFile(temporary, png, { flag: 'wx', mode: 0o600 });
            validate();
            privateDirectory(this.directory);
            renameSync(temporary, file);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') this.cleanup.remove(temporary, png.length);
            throw error;
        }
        return { id, path: file, bytes: png.length };
    }

    close(): void {
        this.prune(Infinity);
        privateDirectory(this.directory);
        removeEmpty(this.directory);
        removeEmpty(this.parent);
    }
}
