/** Private, ephemeral PNGs. Worker paths are only ever rendered, never opened here. */
import { createHash, randomUUID } from 'node:crypto';
import { readdirSync, renameSync, rmdirSync, unlinkSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join, posix, win32 } from 'node:path';
import type { HubConfig } from '../config.ts';
import { sessionLaunch } from '../configurations/session.ts';
import { readManagedSession } from '../launch/managed-sessions.ts';
import { privateDirectory } from '../subagents/storage.ts';
import { ToolFailure } from '../worker/tool-context.ts';

export function screenshotRoot(config: HubConfig): string {
    return config.computerUse.screenshots.directory || join(config.dataDir, 'cache', 'screenshots');
}

export function workerDirectory(config: HubConfig, id: string): string {
    const launch = sessionLaunch(config, id)?.launch;
    if (launch?.computerUse) return launch.computerUse.screenshotDirectory;
    const target = launch?.management?.target ?? readManagedSession(config, id)?.launcher.target;
    const local = target ? target.kind === 'local' : (launch?.launcher ?? config.launcher).kind === 'simplex-worker';
    if (!local) {
        throw new ToolFailure('screenshot_directory_unavailable',
            'configure the shared screenshot directory in the launch profile');
    }
    return screenshotRoot(config);
}

function removeEmpty(path: string): void {
    try { rmdirSync(path); }
    catch (error) {
        if (!['ENOENT', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    }
}

/** A Hub restart invalidates every frame. Only remove our exact, generated names. */
export function clearOrphans(root: string): void {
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
                    unlinkSync(join(path, file.name));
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
    private files: { path: string; bytes: number; expires: number }[] = [];
    private bytes = 0;

    constructor(config: HubConfig, session: string, workerRoot: string) {
        this.limits = config.computerUse.screenshots;
        const scope = 'session-' + createHash('sha256').update(session).digest('hex').slice(0, 32);
        const run = 'run-' + randomUUID();
        this.parent = join(screenshotRoot(config), scope);
        this.directory = join(this.parent, run);
        const paths = posix.isAbsolute(workerRoot) ? posix : win32;
        this.target = name => paths.join(workerRoot, scope, run, name);
    }

    prune(reserve = 0): boolean {
        const now = Date.now();
        while (this.files.length && (this.files[0]!.expires <= now
            || this.bytes + reserve > this.limits.maxBytes
            || (reserve && this.files.length >= this.limits.maxFrames))) {
            const file = this.files[0]!;
            privateDirectory(this.directory);
            try { unlinkSync(file.path); }
            catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
            this.files.shift();
            this.bytes -= file.bytes;
        }
        return this.files.length > 0;
    }

    async publish(png: Buffer, validate: () => void): Promise<{ id: string; path: string }> {
        if (png.length > this.limits.maxBytes) {
            throw new ToolFailure('capture_too_large', 'screenshot exceeds cache size limit');
        }
        const id = 'frame-' + randomUUID();
        const name = id + '.png';
        const file = join(this.directory, name);
        const temporary = file + '.tmp';
        privateDirectory(this.directory, true);
        try {
            await writeFile(temporary, png, { flag: 'wx', mode: 0o600 });
            validate();
            privateDirectory(this.directory);
            this.prune(png.length);
            renameSync(temporary, file);
        } catch (error) {
            privateDirectory(this.directory);
            try { unlinkSync(temporary); } catch { /* startup cleanup handles leftovers */ }
            throw error;
        }
        this.files.push({ path: file, bytes: png.length, expires: Date.now() + 1000 * this.limits.ttlSeconds });
        this.bytes += png.length;
        return { id, path: this.target(name) };
    }

    close(): void {
        this.prune(Infinity);
        privateDirectory(this.directory);
        removeEmpty(this.directory);
        removeEmpty(this.parent);
    }
}
