/** Session snapshots decouple existing conversations from later library edits. */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { join, resolve, isAbsolute } from 'node:path';
import { randomUUID } from 'node:crypto';
import { sessionDir } from '../launch/config-render.ts';
import { mergeConfig, resolveLauncherCwd } from '../config.ts';
import type { HubConfig } from '../config.ts';
import type { WorkerEndpoints } from '../launch/invocation.ts';
import { ConfigurationStore, launchDocument, workerSnapshot, writeConfigFile, configError } from './store.ts';
import type { LaunchDocument } from './store.ts';
import { managedRecordPath } from '../launch/managed-sessions.ts';

import type { ConfigSelection } from '../../shared/configurations.ts';
export type { ConfigSelection } from '../../shared/configurations.ts';

/** Both selectors are required together. Legacy sessions may omit both. */
export function selection(raw: unknown): ConfigSelection | null {
    const value = raw as Partial<ConfigSelection> | null;
    if (!value || (value.launchConfig === undefined && value.workerConfig === undefined)) return null;
    if (typeof value.launchConfig !== 'string' || typeof value.workerConfig !== 'string') {
        throw configError('Select both a launch configuration and a worker configuration');
    }
    return { launchConfig: value.launchConfig, workerConfig: value.workerConfig };
}

interface SnapshotHooks {
    check?: ((launch: LaunchDocument, snapshot: string) => void) | undefined;
    /** The registry write must finish synchronously, before we discard the backup. */
    commit?: () => undefined;
}

/** Keep the previous directory recoverable until the caller has persisted
 * the session that owns the new snapshot. */
export function snapshotConfigs(store: ConfigurationStore, sessionId: string, selected: ConfigSelection, replace = false,
    { check, commit }: SnapshotHooks = {}): void {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(sessionId)) throw configError('Invalid session ID');
    const launch = store.read('launch', selected.launchConfig);
    const worker = store.read('worker', selected.workerConfig);
    const document = launchDocument(launch.text, store.config);
    const managed = document.management;
    const root = sessionDir(store.config, sessionId);
    const snapshot = workerSnapshot(worker.text, managed ? undefined : root);
    check?.(document, snapshot);
    const destination = join(root, 'config');
    if (existsSync(managedRecordPath(store.config, sessionId))) {
        throw configError('Managed allocation configuration is immutable; create a new session to change its source or target', 409);
    }
    if (managed && (existsSync(join(root, 'session.lock'))
        || existsSync(join(destination, 'startup-worker.yaml')) || existsSync(join(root, 'state')))) {
        throw configError('Legacy worker data requires explicit migration; create a fresh managed session instead', 409);
    }
    if (existsSync(destination) && !replace) throw configError('Session configuration already exists', 409);
    mkdirSync(root, { recursive: true });
    const temporary = join(root, `.config-${randomUUID()}`);
    const backup = join(root, `.config-backup-${randomUUID()}`);
    mkdirSync(temporary, { mode: 0o700 });
    let moved = false;
    try {
        writeConfigFile(join(temporary, 'launch.jsonc'), launch.text);
        writeConfigFile(join(temporary, 'config.yaml'), snapshot);
        writeConfigFile(join(temporary, 'source.json'), JSON.stringify({ ...selected, launchRevision: launch.revision, workerRevision: worker.revision }));
        if (existsSync(destination)) { renameSync(destination, backup); moved = true; }
        let published = false;
        try {
            renameSync(temporary, destination);
            published = true;
            commit?.();
        } catch (error) {
            // Only roll back the directory we published. A failed first rename
            // must never remove unrelated files at the destination.
            if (published) renameSync(destination, temporary);
            if (moved) renameSync(backup, destination);
            throw error;
        }
    } finally {
        rmSync(temporary, { recursive: true, force: true });
    }
    if (moved) rmSync(backup, { recursive: true, force: true });
}

/** The published snapshot is authoritative for its configuration selectors.
 * A missing or invalid source file belongs to legacy/incomplete snapshots and
 * leaves the persisted spec unchanged. */
export function snapshotSelection(config: HubConfig, id: string): ConfigSelection | null {
    const path = join(sessionDir(config, id), 'config', 'source.json');
    if (!existsSync(path)) return null;
    try {
        const source: unknown = JSON.parse(readFileSync(path, 'utf8'));
        return selection(source);
    } catch {
        return null;
    }
}

export function sessionLaunch(config: HubConfig, id: string): { config: HubConfig; launch: LaunchDocument } | null {
    const path = join(sessionDir(config, id), 'config', 'launch.jsonc');
    if (!existsSync(path)) return null;
    const launch = launchDocument(readFileSync(path, 'utf8'), config);
    const resolved = mergeConfig(config, { launcher: launch.launcher, worker: launch.worker ?? {} });
    const directory = join(sessionDir(config, id), 'config');
    if (resolved.launcher.cwd) resolved.launcher.cwd = resolveLauncherCwd(directory, resolved.launcher.cwd);
    if (!launch.management && launch.worker?.bin && !isAbsolute(launch.worker.bin)) resolved.worker.bin = resolve(directory, launch.worker.bin);
    return { config: resolved, launch };
}

/** Replace only origin/prefix, retaining Hub-issued session identity and token.
 * Explicit origins handle containers and reverse proxies without trusting Host. */
export function launchEndpoints(base: WorkerEndpoints, launch: LaunchDocument): WorkerEndpoints {
    const result = { ...base };
    for (const key of ['events', 'confirm', 'tools'] as const) {
        const url = new URL(base[key]);
        if (launch.worker?.connectHost) url.hostname = launch.worker.connectHost;
        const origin = launch.endpoints?.[key];
        if (origin) {
            const advertised = new URL(origin);
            advertised.pathname = advertised.pathname.replace(/\/$/, '') + url.pathname;
            advertised.search = url.search;
            result[key] = advertised.toString();
        } else result[key] = url.toString();
    }
    return result;
}
