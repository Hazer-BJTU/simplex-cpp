/** Durable, editable configuration library. Files retain comments and are never
 * expanded in place: session-specific values belong in session snapshots. */
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync, lstatSync } from 'node:fs';
import { join, win32 } from 'node:path';
import { homedir } from 'node:os';
import { isMap, parseDocument } from 'yaml';
import { ConfigError, defaultConfig, hubRoot, mergeConfig, parseConfigText, qualifiedWindowsPath, validateConfig } from '../config.ts';
import { targetPaths } from '../launch/management.ts';
import { persistenceChild } from '../launch/config-file.ts';
import type { HubConfig } from '../config.ts';
import { managementPolicy, separateLocalRoot, defaultLocalRoot } from '../launch/managed-sessions.ts';
import type { ManagementPolicy } from '../launch/managed-sessions.ts';
import { expandToolSchemas } from './tool-schemas.ts';

import type { ConfigKind, ConfigFile } from '../../shared/configurations.ts';
export type { ConfigKind, ConfigFile } from '../../shared/configurations.ts';
export interface LaunchDocument {
    /** Target-side view of the Hub's dedicated, pre-shared screenshot directory. */
    computerUse?: { screenshotDirectory: string };
    /** Optional explicit target management; legacy launch commands are ignored when enabled. */
    management?: ManagementPolicy;
    launcher: HubConfig['launcher'];
    worker?: Partial<Pick<HubConfig['worker'], 'bin' | 'args' | 'threads' | 'connectHost' | 'stopTimeoutMs' | 'sigtermGraceMs' | 'sigkillGraceMs'>>;
    env?: Record<string, string>;
    /** Optional externally reachable WebSocket origins, including proxy prefix. */
    endpoints?: { events?: string; confirm?: string; tools?: string };
}

/** Only an explicitly identified remote target changes the path convention. */
export function screenshotPaths(launch?: LaunchDocument) {
    return targetPaths(launch?.management?.target ?? { kind: 'local' });
}

/** A status-bearing error is translated by the authenticated HTTP router. */
export function configError(message: string, status = 400): Error & { status: number } {
    return Object.assign(new Error(message), { status });
}

/** Publish one complete private file; callers perform revision checks first. */
export function writeConfigFile(path: string, text: string): void {
    const temporary = `${path}.${randomUUID()}.tmp`;
    try {
        writeFileSync(temporary, text, { flag: 'wx', mode: 0o600 });
        renameSync(temporary, path);
    } finally {
        rmSync(temporary, { force: true });
    }
}

/** Parse worker YAML with bounded aliases, retaining comments and unknown keys.
 * Only Hub-managed fields and selected model references are checked here;
 * plugin-specific values remain the worker's responsibility. */
function parseWorker(text: string, intAsBigInt = false) {
    const doc = parseDocument(text, { intAsBigInt });
    if (doc.errors.length) {
        const error = doc.errors[0];
        throw configError(`Invalid YAML at line ${error?.linePos?.[0]?.line ?? '?'}: ${error?.code}`);
    }
    if (!isMap(doc.contents)) throw configError('Worker configuration must be a YAML mapping');
    let value: Record<string, unknown>;
    try { value = doc.toJS({ maxAliasCount: 100 }); }
    catch { throw configError('Worker YAML exceeds the alias expansion limit'); }
    const providerExists = (name: unknown): boolean => {
        const providers = value.providers;
        if (typeof name !== 'string' || !providers || typeof providers !== 'object'
            || Array.isArray(providers) || !Object.hasOwn(providers, name)) return false;
        const provider = (providers as Record<string, unknown>)[name];
        if (!provider || typeof provider !== 'object' || Array.isArray(provider)) return false;
        const model = (provider as Record<string, unknown>).model;
        return typeof model === 'string' && model.length > 0;
    };
    if (!providerExists(value.driver_model)) {
        throw configError('driver_model must name a providers entry');
    }
    if (value.modality_assist_model !== undefined &&
        !providerExists(value.modality_assist_model)) {
        throw configError('modality_assist_model must name a providers entry');
    }
    for (const key of ['client', 'persistence']) {
        if (!isMap(doc.get(key, true))) throw configError(`${key} must be a mapping`);
    }
    for (const key of ['state', 'memory']) {
        try { persistenceChild('/session', (value.persistence as Record<string, unknown>)[key] ?? key, key); }
        catch { throw configError(`persistence.${key} must be a relative child directory without ..`); }
    }
    for (const path of [['security'], ['security', 'confirmation'], ['hub_remote_call']]) {
        if (doc.hasIn(path) && !isMap(doc.getIn(path, true))) throw configError(`${path.join('.')} must be a mapping`);
    }
    for (const path of [['client', 'endpoint'], ['security', 'confirmation', 'endpoint'], ['hub_remote_call', 'endpoint']]) {
        const endpoint = doc.getIn(path);
        if (endpoint === undefined && !doc.hasIn(path.slice(0, -1))) continue;
        if (typeof endpoint !== 'string' || !endpoint) throw configError(`${path.join('.')} must be a string`);
        const placeholder = `{{hub.${path[0] === 'client' ? 'events' : path[0] === 'security' ? 'confirm' : 'tools'}_endpoint}}`;
        if (endpoint !== placeholder) {
            try {
                const url = new URL(endpoint);
                if (!['ws:', 'wss:'].includes(url.protocol)) throw new Error();
            } catch { throw configError(`${path.join('.')} must be a WebSocket URL or its Hub placeholder`); }
        }
    }
    return { doc, tools: (value.hub_remote_call as { tools?: unknown } | undefined)?.tools };
}

export function workerDocument(text: string) {
    return parseWorker(text).doc;
}

/** Validate against the installed Hub resources without rewriting library text.
 * Managed launches keep their original bytes when no expansion is requested. */
export function workerSnapshot(text: string, localDirectory?: string): string {
    // Expanding a list must preserve exact integers in unrelated plugin settings.
    const { doc, tools } = parseWorker(text, true);
    try {
        const expanded = expandToolSchemas(doc, tools, join(hubRoot, 'schemas'));
        if (localDirectory === undefined && !expanded) return text;
        if (localDirectory !== undefined) doc.setIn(['persistence', 'directory'], localDirectory);
        const snapshot = doc.toString();
        if (expanded && Buffer.byteLength(snapshot) > 1024 * 1024) {
            throw configError('Expanded worker configuration exceeds 1 MiB', 413);
        }
        return snapshot;
    } catch (error) {
        if (error instanceof ConfigError) throw configError(error.message);
        throw error;
    }
}

/** Validate launcher fields using existing runtime validation, without accepting
 * arbitrary Hub settings in a launch profile. Unknown worker YAML stays intact. */
export function launchDocument(text: string, config: HubConfig): LaunchDocument {
    let value: LaunchDocument;
    try { value = parseConfigText(text, 'launch configuration') as unknown as LaunchDocument; }
    catch (error) {
        const detail = error instanceof Error ? error.message : '';
        const position = /line \d+ column \d+|position \d+/.exec(detail)?.[0];
        throw configError(`Invalid launch JSONC${position ? ` at ${position}` : ''}; check syntax and balanced braces`);
    }
    if (value.worker !== undefined && (!value.worker || typeof value.worker !== 'object' || Array.isArray(value.worker))) {
        throw configError('worker must be a mapping');
    }
    for (const key of Object.keys(value)) {
        if (!['launcher', 'worker', 'env', 'endpoints', 'management', 'computerUse'].includes(key)) throw configError(`Unknown launch field: ${key}`);
    }
    const allowed = ['bin', 'args', 'threads', 'connectHost', 'stopTimeoutMs', 'sigtermGraceMs', 'sigkillGraceMs'] as const;
    for (const key of Object.keys(value.worker ?? {})) {
        if (!(allowed as readonly string[]).includes(key)) throw configError(`Unknown launch worker field: ${key}`);
    }
    // Managed profiles use one router for both run and manage. Supply only an
    // internal compatibility launcher; it is never used to dispatch managed work.
    if (value.management !== undefined && value.launcher === undefined) {
        value.launcher = { ...defaultConfig().launcher, kind: 'command', command: ['simplex', 'run'] };
    }
    if (value.launcher && typeof value.launcher === 'object') {
        delete (value.launcher as unknown as Record<string, unknown>).dockerManagementEnv;
    }
    if (!value.launcher || typeof value.launcher !== 'object' || Array.isArray(value.launcher)) throw configError('launcher is required');
    if (!['command', 'simplex-worker'].includes(value.launcher.kind)) throw configError('launcher.kind is required');
    if (value.launcher.kind === 'simplex-worker' && !value.worker?.bin) throw configError('worker.bin is required for simplex-worker');
    // Library defaults are independent of legacy Hub deployment settings.
    // Otherwise an omitted option would change meaning when the Hub restarts
    // with a different global worker/launcher configuration.
    const defaults = defaultConfig();
    const workerDefaults = Object.fromEntries(allowed.map(key => [key, defaults.worker[key]]));
    value = { ...value, launcher: mergeConfig(defaults.launcher, value.launcher),
        worker: { ...workerDefaults, ...value.worker } };
    try { validateConfig(mergeConfig(config, { launcher: value.launcher, worker: value.worker })); }
    catch (error) {
        if (error instanceof ConfigError) throw configError(error.message);
        throw configError('Invalid launch configuration fields');
    }
    for (const key of ['command', 'args'] as const) {
        if (value.launcher[key] !== undefined && (!Array.isArray(value.launcher[key]) ||
            value.launcher[key].some(item => typeof item !== 'string'))) throw configError(`launcher.${key} must contain strings`);
    }
    if (value.env !== undefined && (!value.env || typeof value.env !== 'object' || Array.isArray(value.env) ||
        Object.values(value.env).some(item => typeof item !== 'string'))) throw configError('env must map names to strings');
    if (value.endpoints !== undefined) {
        if (!value.endpoints || typeof value.endpoints !== 'object' || Array.isArray(value.endpoints)) throw configError('endpoints must be a mapping');
        for (const [key, address] of Object.entries(value.endpoints)) {
            if (!['events', 'confirm', 'tools'].includes(key)) throw configError(`Unknown endpoint: ${key}`);
            let url: URL;
            try { url = new URL(address); }
            catch { throw configError(`Invalid ${key} endpoint origin`); }
            if (!['ws:', 'wss:'].includes(url.protocol) || url.search || url.hash || url.username || url.password) {
                throw configError('Endpoint origins must be ws:// or wss:// URLs without query, fragment or credentials');
            }
        }
    }
    if (value.management !== undefined) {
        try {
            value.management = managementPolicy(value.management);
            separateLocalRoot(config, value.management);
        } catch (error) {
            throw configError(error instanceof Error ? error.message : 'Invalid management policy');
        }
        if (value.launcher.pidFile) throw configError('managed launch does not support pidFile');
    }
    if (value.computerUse !== undefined) {
        const directory = value.computerUse?.screenshotDirectory;
        const paths = screenshotPaths(value);
        const absolute = typeof directory === 'string' && (paths === win32
            ? qualifiedWindowsPath(directory) : paths.isAbsolute(directory));
        if (!absolute || /[\0\r\n]/.test(directory) || Object.keys(value.computerUse).length !== 1) {
            throw configError('computerUse.screenshotDirectory must be an absolute worker path');
        }
    }
    return value;
}

/**
 * Serialize a validated startup snapshot for restart and clean-fork. Managed
 * targets use only management.executable: do not publish the synthetic legacy
 * launcher or worker.bin that launchDocument supplies internally. All effective
 * managed policy, worker arguments, environment and endpoints stay captured.
 * Editable library source text is preserved separately, not rewritten here.
 */
export function serializeLaunchDocument(launch: LaunchDocument): string {
    const document = structuredClone(launch) as Partial<LaunchDocument>;
    if (document.management) {
        delete document.launcher;
        if (document.worker) delete document.worker.bin;
    } else if (document.launcher) {
        delete (document.launcher as unknown as Record<string, unknown>).dockerManagementEnv;
    }
    return JSON.stringify(document);
}

/** One process owns this store. Synchronous revision checks and publication
 * serialize panel edits without holding an asynchronous lock or losing text. */
export class ConfigurationStore {
    readonly config: HubConfig;

    constructor(config: HubConfig) {
        this.config = config;
        for (const kind of ['launch', 'worker'] as const) mkdirSync(this.directory(kind), { recursive: true, mode: 0o700 });
        if (!existsSync(this.path('launch', 'local'))) this.save('launch', 'local', this.template('launch'), null);
        if (!existsSync(this.path('launch', 'docker'))) this.save('launch', 'docker', this.template('launch', 'docker'), null);
        if (!existsSync(this.path('worker', 'default'))) this.save('worker', 'default', this.template('worker'), null);
    }

    directory(kind: ConfigKind): string { return join(this.config.dataDir, 'configs', kind); }

    path(kind: ConfigKind, id: string): string {
        if (!['launch', 'worker'].includes(kind) || typeof id !== 'string'
            || !/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw configError('Invalid configuration kind or ID');
        return join(this.directory(kind), `${id}.${kind === 'launch' ? 'jsonc' : 'yaml'}`);
    }

    list(kind: ConfigKind): string[] {
        this.path(kind, 'check');
        const suffix = kind === 'launch' ? '.jsonc' : '.yaml';
        return readdirSync(this.directory(kind)).filter(name => name.endsWith(suffix) && lstatSync(join(this.directory(kind), name)).isFile())
            .map(name => name.slice(0, -suffix.length)).filter(id => /^[A-Za-z0-9_-]{1,128}$/.test(id)).sort();
    }

    /** Read source only on demand; list responses never include credentials. */
    read(kind: ConfigKind, id: string): ConfigFile {
        const path = this.path(kind, id);
        if (!existsSync(path)) throw configError('Configuration not found', 404);
        const stat = lstatSync(path);
        if (!stat.isFile()) throw configError('Configuration must be a regular file');
        if (stat.size > 1024 * 1024) throw configError('Configuration exceeds 1 MiB', 413);
        const text = readFileSync(path, 'utf8');
        return { kind, id, text, revision: createHash('sha256').update(text).digest('hex') };
    }

    validate(kind: ConfigKind, text: string): void {
        if (typeof text !== 'string' || Buffer.byteLength(text) > 1024 * 1024) throw configError('Configuration must be text, at most 1 MiB');
        if (kind === 'launch') launchDocument(text, this.config);
        else if (kind === 'worker') workerSnapshot(text);
        else throw configError('Invalid configuration kind');
    }

    /** null creates a new file; an existing file requires its current revision. */
    save(kind: ConfigKind, id: string, text: string, revision: string | null): ConfigFile {
        const path = this.path(kind, id);
        const previous = existsSync(path) ? this.read(kind, id) : null;
        if ((previous?.revision ?? null) !== revision) throw configError('Configuration changed; reload before saving', 409);
        this.validate(kind, text);
        writeConfigFile(path, text);
        return this.read(kind, id);
    }

    remove(kind: ConfigKind, id: string, revision: string): void {
        if (this.read(kind, id).revision !== revision) throw configError('Configuration changed; reload before deleting', 409);
        rmSync(this.path(kind, id));
    }

    /** Installation templates never copy the current deployment's launcher or model
     * settings. Live addresses and session tokens are bound only at startup. */
    template(kind: ConfigKind, source: 'default' | 'docker' | 'managed' = 'default'): string {
        if (!['default', 'docker', 'managed'].includes(source)) throw configError('Unknown template source');
        if (source === 'managed') {
            if (kind !== 'launch') throw configError('Managed is a launch template');
            return readFileSync(join(hubRoot, 'schemas', 'managed.jsonc'), 'utf8')
                .replace('"__HUB_CWD__"', JSON.stringify(homedir()))
                .replace('"__WORKER_ROOT__"', JSON.stringify(join(homedir(), '.simplex-worker', 'allocations')));
        }
        if (source === 'docker') {
            if (kind !== 'launch') throw configError('Docker is a launch template');
            return readFileSync(join(hubRoot, 'schemas', 'docker.jsonc'), 'utf8')
                .replace('"__HUB_CWD__"', JSON.stringify(homedir()));
        }
        if (kind === 'launch') {
            return readFileSync(join(hubRoot, 'schemas', 'local.jsonc'), 'utf8')
                .replace('"__HUB_CWD__"', JSON.stringify(homedir()))
                .replace('"__WORKER_ROOT__"', JSON.stringify(defaultLocalRoot(this.config)));
        }
        const doc = workerDocument(readFileSync(join(hubRoot, 'schemas', 'worker.yaml'), 'utf8'));
        doc.setIn(['client', 'endpoint'], '{{hub.events_endpoint}}');
        doc.setIn(['security', 'confirmation', 'endpoint'], '{{hub.confirm_endpoint}}');
        doc.setIn(['persistence', 'directory'], '{{session.directory}}');
        return doc.toString();
    }
}
