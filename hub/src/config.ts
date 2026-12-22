/**
 * @file hub configuration: defaults, loading, path resolution, validation.
 *
 * The hub uses one JSON document with optional `//` and block comments. A
 * comment-tolerant reader keeps the file self-documenting without adding a
 * YAML dependency; the same document stays valid JSON after comments are
 * stripped. Relative paths are resolved against the directory of the
 * configuration file, mirroring the worker's own rule (`load/README.md`);
 * command-line overrides resolve against the process working directory.
 *
 * The worker configuration the hub *generates* is a different document: see
 * src/launch/config-render.ts.
 */
import { normalizeBackground, type BackgroundOptions } from '../shared/background.ts';
import { homedir } from 'node:os';
import { existsSync, readFileSync } from 'node:fs';
import { SCENARIOS } from './mock/provider.ts';
import type { Scenario } from './mock/provider.ts';
import { dirname, isAbsolute, parse, resolve, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MIN_LOG_RING_BYTES } from './util/log-preview.ts';
import { isValidSessionId } from './state/session-id.ts';

/** Runtime asset root: `hub/` in source, `hub/dist/` in the installed package. */
export const hubRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Configuration error raised for unusable files or values. */
export class ConfigError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'ConfigError';
    }
}

/** Launcher kinds the hub understands; see src/launch/launcher.ts. */
export const LAUNCHER_KINDS = ['simplex-worker', 'command'] as const;

/** One launcher kind. */
export type LauncherKind = (typeof LAUNCHER_KINDS)[number];

/**
 * One provider profile, copied into the generated worker configuration.
 *
 * The hub reads only `plugin` and `model`; the rest is the provider plugin's
 * own vocabulary, which is why the index signature is there.
 */
export interface ProviderProfile {
    plugin?: string;
    model: string;
    [field: string]: unknown;
}

/** The hub's complete configuration, exactly as `defaultConfig()` produces it. */
export interface HubConfig {
    listen: { host: string; port: number };
    /** Dedicated worker tool-request listener; empty host inherits listen.host. */
    toolRequests: {
        host: string; port: number; timeoutMs: number; questionTimeoutMs: number;
        maxConnections: number;
    };
    dataDir: string;
    /** Optional access to this Hub's interactive desktop. */
    computerUse: {
        enabled: boolean;
        authorization: 'allowlist' | 'session';
        allowedSessions: string[];
        permissions: { mouse: boolean; keyboard: boolean };
        frameTtlSeconds: number;
        screenshots: { directory: string; maxEdge: number; maxFrames: number; maxBytes: number; ttlSeconds: number };
    };
    /** Resource bounds for Hub-managed headless worker families. */
    subagents: {
        maxLive: number;
        maxChildren: number;
        maxDepth: number;
        startupTimeoutMs: number;
        maxReceipts: number;
        receiptTtlMs: number;
        conversationBytes: number;
    };
    /** Empty token disables panel authentication on a loopback listener. */
    panel: {
        token: string;
        /** Operator-selected desktop program on the Hub host. {file} is one argv entry. */
        editor?: { command: string; args?: string[] };
        background?: Omit<BackgroundOptions, 'opacity' | 'frameOpacity'> & {
            opacity: number | BackgroundOptions['opacity'];
            frameOpacity?: number | BackgroundOptions['frameOpacity'];
        };
    };
    worker: {
        bin: string;
        args: string[];
        threads: number;
        /**
         * Host the hub advertises to workers, when it is not the one it bound.
         *
         * A hub that listens on `0.0.0.0` cannot advertise that address — a
         * worker would try to connect to itself — so the default has always been
         * "loopback for a wildcard bind", which is wrong the moment a worker is
         * not on this machine. This is the address to use instead: a bridge
         * address (`172.17.0.1`) for a container, a LAN name for a fleet.
         */
        connectHost: string;
        /**
         * Omit to inherit the deployed worker's default. An explicit prompt
         * file for new sessions is relative to the worker's installation
         * directory (`load::parse_configuration` reads it exactly that way).
         * The hub deliberately keeps no directory of its own here: a prompt is
         * an asset of the deployed worker, so a session spec stays portable to
         * a worker running on another machine or inside a container.
         */
        systemPromptFile?: string;
        maxExchanges: number;
        autoCompactThreshold: number;
        maxAutoCompactions: number;
        eventCapacity: number;
        confirmationTimeoutMs: number;
        /** Include the optional hub remote-call toolset in new worker configs. */
        hubRemoteCall: boolean;
        payloadCapacity: number;
        signalCapacity: number;
        writeCapacity: number;
        initialBackoffMs: number;
        maxBackoffMs: number;
        idleTimeoutSeconds: number;
        stopTimeoutMs: number;
        sigtermGraceMs: number;
        sigkillGraceMs: number;
        persistence: { enabled: boolean; backend?: 'json' | 'sqlite' };
        memoryRetention: { maxArchives: number };
        environment: { workspace: string; platform: string; software: string[] };
    };
    providerProfiles: Record<string, ProviderProfile>;
    launcher: {
        kind: LauncherKind;
        command: string[];
        args: string[];
        cwd: string;
        pidFile: string;
    };
    mock: {
        enabled: boolean;
        listen: string;
        profile: string;
        scenario: Scenario;
        slowMs: number;
        /** The command `auto` proposes; empty uses the provider's default. */
        toolCommand: string;
    };
    limits: {
        transcriptEvents: number;
        transcriptBytes: number;
        logLines: number;
        /** UTF-8 bytes in complete retained log entries, including annotations; minimum 64. */
        logRingBytes: number;
        logBytes: number;
        logFiles: number;
        maxMessageBytes: number;
        pingIntervalMs: number;
        confirmIdentityHoldMs: number;
    };
    forceKillProcessGroup: boolean;
}

/** A fresh default configuration object; never shared or mutated in place. */
export function defaultConfig(): HubConfig {
    return {
        listen: { host: '127.0.0.1', port: 8800 },
        toolRequests: {
            host: '', port: 8801, timeoutMs: 120000, questionTimeoutMs: 1800000,
            maxConnections: 128,
        },
        dataDir: resolve(homedir(), '.simplex', 'hub'),
        computerUse: {
            enabled: false, authorization: 'allowlist', allowedSessions: [],
            permissions: { mouse: false, keyboard: false },
            frameTtlSeconds: 60,
            screenshots: { directory: '', maxEdge: 1280, maxFrames: 20, maxBytes: 128 * 1024 * 1024, ttlSeconds: 600 },
        },
        subagents: {
            maxLive: 16, maxChildren: 4, maxDepth: 3,
            startupTimeoutMs: 30000, maxReceipts: 200,
            receiptTtlMs: 3600000, conversationBytes: 1024 * 1024,
        },
        // Empty string disables panel authentication. Non-loopback listeners
        // require a token (validated below): the worker-facing payload channel
        // is an approval authority (docs/core/worker-protocol.md).
        panel: { token: '' },
        worker: {
            bin: process.platform === 'win32'
                ? '../build-windows-msvc/bin/simplex_worker.exe' : '../build/bin/simplex_worker',
            args: [],
            threads: 1,
            // Empty means "derive it from the listener": loopback, or the host
            // it is bound to.
            connectHost: '',
            maxExchanges: 512,
            autoCompactThreshold: 0,
            maxAutoCompactions: 5,
            eventCapacity: 1024,
            confirmationTimeoutMs: 120000,
            hubRemoteCall: true,
            // Transport settings copied into every generated worker config;
            // the defaults are the worker's own (docs/core/worker-protocol.md).
            payloadCapacity: 256,
            signalCapacity: 256,
            writeCapacity: 256,
            initialBackoffMs: 250,
            maxBackoffMs: 10000,
            idleTimeoutSeconds: 0,
            // How long a graceful stop may take before the hub escalates.
            stopTimeoutMs: 15000,
            // Grace periods for the escalating stop: SIGTERM first, then
            // SIGKILL (optionally to the process group).
            sigtermGraceMs: 5000,
            sigkillGraceMs: 2000,
            persistence: { enabled: true, backend: 'sqlite' },
            memoryRetention: { maxArchives: 5 },
            environment: { workspace: '', platform: '', software: [] },
        },
        // Maps directly onto the worker's `providers` + `driver_model`.
        providerProfiles: {
            deepseek: {
                plugin: 'deepseek',
                model: 'deepseek-flash',
                config: { reasoning: { effort: 'high' } },
                endpoint: {
                    base_url: 'https://api.deepseek.com',
                    auth: { scheme: 'bearer', api_key: '${DEEPSEEK_API_KEY}' },
                },
                retry: { max_attempts: 3, initial_backoff_ms: 500, max_backoff_ms: 120000 },
            },
            mock: {
                plugin: 'deepseek',
                model: 'mock-flash',
                endpoint: {
                    base_url: 'http://127.0.0.1:0',
                    auth: { scheme: 'none' },
                },
                retry: { max_attempts: 0 },
            },
        },
        launcher: {
            kind: 'simplex-worker',
            // `command` launcher only: template array, e.g.
            // ["bash", "scripts/simplex-run.sh", "{session}", "{config}"].
            command: [],
            // `simplex-worker` only: extra arguments appended after the
            // generated --config/--session/--threads.
            args: [],
            // Working directory for the spawned command; empty means the
            // per-session directory.
            cwd: '',
            // Set when the launcher daemonizes: the supervisor then signals the
            // pid in this file instead of the process it spawned.
            pidFile: '',
        },
        mock: {
            enabled: false,
            listen: '127.0.0.1:0',
            // Provider profile rewritten with the resolved mock address.
            profile: 'mock',
            // Fallback scenario for a model name without a mock-* suffix.
            scenario: 'auto',
            // Delay used by the "slow" scenario, in milliseconds.
            slowMs: 1500,
            // The command the `auto` scenario proposes. Its default writes to
            // the working directory; overriding it with something like
            // `hostname` is how a containerised worker demo shows *where* the
            // tool ran rather than asserting that it did.
            toolCommand: '',
        },
        limits: {
            // In-memory budgets per session: an entry count plus a byte ceiling,
            // because a single model response can dwarf a thousand small events.
            transcriptEvents: 5000,
            transcriptBytes: 32 * 1024 * 1024,
            logLines: 500,
            logRingBytes: 256 * 1024,
            // On-disk worker log rotation.
            logBytes: 8 * 1024 * 1024,
            logFiles: 2,
            maxMessageBytes: 32 * 1024 * 1024,
            // Server-side WebSocket ping interval for worker connections, in
            // milliseconds; zero disables it. A half-open socket must not keep
            // looking like a live worker.
            pingIntervalMs: 30000,
            // How long a confirmation with an unverified worker identity is
            // held before it is denied. Always clamped to the confirmation
            // deadline; see src/worker/confirmation.ts.
            confirmIdentityHoldMs: 15000,
        },
        // Off by default: SIGKILL to the worker's process group also kills its
        // descendants, which the worker's own cleanup deliberately does not
        // promise. Enable it, or use the panel's explicit force-kill action.
        forceKillProcessGroup: false,
    };
}

/** True for a plain JSON object (not an array, not null). */
function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Subtrees whose shape belongs to the user rather than to the hub.
 *
 * A provider profile is handed to the worker largely as written, so its keys
 * are the plugin's vocabulary, not the hub's.
 */
const OPAQUE_CONFIG_PATHS = new Set(['providerProfiles']);

/**
 * Collect configuration keys that the hub does not know.
 *
 * The defaults *are* the schema. Deriving it by walking them means a new option
 * cannot be added without automatically being accepted, and a misspelled or
 * stale key is reported instead of being merged in and silently ignored — the
 * failure mode that makes a typo in `limits.logLines` look like a hub bug.
 */
function unknownConfigKeys(
    value: object,
    shape: object,
    prefix = '',
): string[] {
    const found: string[] = [];
    const expectedKeys = shape as Record<string, unknown>;
    for (const [key, item] of Object.entries(value)) {
        const path = prefix ? `${prefix}.${key}` : key;
        if (path === "panel.editor" || path === "panel.background") continue; // Validated explicitly: optional and union-valued.
        const expected = expectedKeys[key];
        if (expected === undefined) {
            found.push(path);
            continue;
        }
        if (OPAQUE_CONFIG_PATHS.has(path)) continue;
        if (isPlainObject(item) && isPlainObject(expected)) {
            found.push(...unknownConfigKeys(item, expected, path));
        }
    }
    return found;
}

/**
 * Recursively overlay `override` onto `base`; arrays replace, objects merge.
 *
 * The return type is the base's: an override may add, change, or omit keys, but
 * what comes out is a whole configuration, and saying so is what lets the rest
 * of the hub read it without a null check on every field.
 */
export function mergeConfig<T>(base: T, override: unknown): T {
    if (!isPlainObject(override)) return override as T;
    const result: Record<string, unknown> = isPlainObject(base) ? { ...base } : {};
    for (const [key, value] of Object.entries(override)) {
        const existing = isPlainObject(base) ? base[key] : undefined;
        result[key] = isPlainObject(value) && isPlainObject(existing)
            ? mergeConfig(existing, value)
            : value;
    }
    return result as T;
}

/**
 * Remove `//` and block comments from JSON text without touching string
 * contents. Removed characters become spaces so byte offsets — and therefore
 * parse-error positions — stay meaningful.
 *
 * @returns JSON text with comments blanked out.
 */
export function stripJsonComments(text: string): string {
    let out = '';
    let index = 0;
    let inString = false;
    let escaped = false;
    while (index < text.length) {
        const char = text[index] as string;
        if (inString) {
            out += char;
            if (escaped) escaped = false;
            else if (char === '\\') escaped = true;
            else if (char === '"') inString = false;
            index += 1;
            continue;
        }
        if (char === '"') {
            inString = true;
            out += char;
            index += 1;
            continue;
        }
        if (char === '/' && text[index + 1] === '/') {
            while (index < text.length && text[index] !== '\n') {
                out += ' ';
                index += 1;
            }
            continue;
        }
        if (char === '/' && text[index + 1] === '*') {
            while (index < text.length && !(text[index] === '*' && text[index + 1] === '/')) {
                out += text[index] === '\n' ? '\n' : ' ';
                index += 1;
            }
            out += '  ';
            index += 2;
            continue;
        }
        out += char;
        index += 1;
    }
    return out;
}

/** Parse comment-tolerant JSON, reporting the file and offset on failure. */
export function parseConfigText(text: string, file: string): Record<string, unknown> {
    try {
        const value: unknown = JSON.parse(stripJsonComments(text));
        if (!isPlainObject(value)) {
            throw new ConfigError(`${file}: configuration must be a JSON object`);
        }
        return value;
    } catch (error) {
        if (error instanceof ConfigError) throw error;
        const message = error instanceof Error ? error.message : String(error);
        throw new ConfigError(`${file}: ${message}`);
    }
}

/** Resolve a possibly relative path against `base`; absolute paths pass through. */
export function resolveAgainst(base: string, value: string): string {
    return isAbsolute(value) ? value : resolve(base, value);
}

/** Windows accepts current-drive roots as absolute. They are ambiguous between processes. */
export function qualifiedWindowsPath(path: string): boolean {
    return win32.isAbsolute(path) && win32.parse(path).root.length > 1;
}

function checkScreenshotRoot(path: string): void {
    if (process.platform === 'win32' && typeof path === 'string' && win32.parse(path).root
        && !qualifiedWindowsPath(path)) {
        throw new ConfigError('computerUse screenshot storage requires a relative path or a qualified drive or UNC path');
    }
}

/** Resolve ordinary relative launcher paths without consulting a drive's current directory. */
export function resolveLauncherCwd(base: string, value: string): string {
    const root = parse(value).root;
    if (process.platform === 'win32' && root && (!isAbsolute(value) || root.length === 1)) {
        throw new Error('launcher.cwd must be relative to its base or a fully qualified Windows path');
    }
    return resolve(base, value);
}

/** Apply path resolution to a merged configuration. */
function resolvePaths(config: HubConfig, baseDir: string): HubConfig {
    normalizePanelBackground(config);
    if (config.panel?.background?.image) {
        config.panel.background.image = resolveAgainst(baseDir, config.panel.background.image);
    }
    const screenshots = config.computerUse?.screenshots;
    if (config.computerUse?.enabled && !screenshots?.directory) checkScreenshotRoot(config.dataDir);
    config.dataDir = resolveAgainst(baseDir, config.dataDir);
    if (typeof screenshots?.directory === 'string' && screenshots.directory) {
        checkScreenshotRoot(screenshots.directory);
        screenshots.directory = resolveAgainst(baseDir, screenshots.directory);
    }
    config.worker.bin = resolveAgainst(baseDir, config.worker.bin);
    if (config.worker.environment.workspace) {
        config.worker.environment.workspace =
            resolveAgainst(baseDir, config.worker.environment.workspace);
    }
    return config;
}

/** Throw a ConfigError unless `condition` holds. */
function check(condition: unknown, message: string): asserts condition {
    if (!condition) throw new ConfigError(message);
}

/**
 * Validate a worker prompt path and return it unchanged.
 *
 * The worker reads `worker.system_prompt_file` relative to its own installation
 * directory and refuses anything else (`load/src/configuration.cpp`), so a path
 * the worker would reject must not reach a session's generated configuration.
 * The hub cannot check that the file exists — the worker may run on another
 * machine or inside a container — which is exactly why the path stays relative.
 *
 * The rule is deliberately PLATFORM-NEUTRAL rather than `node:path`'s: the hub
 * may be preparing a configuration for a worker on another OS, where a leading
 * `\` or a drive letter means something `path.isAbsolute()` on this host does
 * not report. The worker stays the authoritative validator, because only it
 * knows the installation directory it will resolve against.
 */
export function checkPromptFile(value: unknown, field: string): string {
    const path = typeof value === 'string' ? value : '';
    // A leading separator of either kind, or a drive letter — with or without a
    // following separator, since `C:prompts` is drive-relative and still not
    // relative to the installation directory.
    const rooted = path.startsWith('/') || path.startsWith('\\') || /^[A-Za-z]:/.test(path);
    if (path.length === 0 || path.includes('\0') || rooted
        || path.split(/[\\/]+/).includes('..')) {
        throw new ConfigError(`${field} must be a nonempty path relative to the worker's `
            + 'installation directory, without a root or a ".." component');
    }
    return path;
}

/** Normalize optional decoration without adding disabled/default scaffolding. */
function normalizePanelBackground(config: HubConfig): void {
    if (!isPlainObject(config.panel) || config.panel.background === undefined) return;
    try {
        const background = normalizeBackground(config.panel.background);
        if (background.image) config.panel.background = background;
        else delete config.panel.background;
    } catch (error) {
        throw new ConfigError((error as Error).message);
    }
}

/** Validate a merged configuration; throws ConfigError with a specific reason. */
export function validateConfig(config: HubConfig): HubConfig {
    check(isPlainObject(config), 'configuration must be an object');
    normalizePanelBackground(config);
    // Named before the generic unknown-key check, which would report the same
    // field without saying what replaced it.
    if (isPlainObject(config.worker) && Object.hasOwn(config.worker, 'promptsDir')) {
        throw new ConfigError('worker.promptsDir is no longer supported: '
            + 'worker.systemPromptFile is relative to the worker\'s installation directory');
    }
    // The legacy `command` + `docker run` launcher is gone; Docker targets are
    // managed launch profiles now. Hub configurations written by an older
    // release still carry this default, so ignore it instead of refusing to
    // start after an upgrade. Normalized launch documents also discard it.
    if (isPlainObject(config.launcher) && Object.hasOwn(config.launcher, 'dockerManagementEnv')) {
        delete (config.launcher as HubConfig['launcher'] & { dockerManagementEnv?: unknown })
            .dockerManagementEnv;
    }
    // Legacy Markdown export is no longer a worker policy. Accept old files,
    // but keep it out of the effective configuration and future serialization.
    if (isPlainObject(config.worker?.persistence)) {
        delete (config.worker.persistence as Record<string, unknown>).readable;
    }
    const shape = defaultConfig();
    // Optional override remains a known key even though defaults omit it.
    shape.worker.systemPromptFile = '';
    const unknown = unknownConfigKeys(config, shape);
    check(unknown.length === 0,
        `unknown configuration ${unknown.length === 1 ? 'key' : 'keys'}: ${unknown.join(', ')}`);
    check(typeof config.listen?.host === 'string' && config.listen.host.length > 0,
        'listen.host must be a nonempty string');
    const port = config.listen?.port;
    check(Number.isInteger(port) && port >= 0 && port <= 65535,
        'listen.port must be an integer between 0 and 65535');
    for (const [key, value] of Object.entries(config.subagents ?? {})) {
        check(Number.isSafeInteger(value) && value > 0 && value <= 2147483647,
            `subagents.${key} must be an integer between 1 and 2147483647`);
    }
    check(isPlainObject(config.subagents)
        && Object.keys(defaultConfig().subagents).every(key => Object.hasOwn(config.subagents, key)),
        'subagents must contain all resource limits');
    check(config.subagents.conversationBytes >= 4096,
        'subagents.conversationBytes must be at least 4096');
    check(config.subagents.maxLive <= 128 && config.subagents.maxChildren <= 32
        && config.subagents.maxDepth <= 16 && config.subagents.maxReceipts <= 1000,
        'subagent limits exceed supported maxima (128 live, 32 children, depth 16, 1000 receipts)');
    const desktop = config.computerUse;
    check(desktop?.authorization === 'allowlist' || desktop?.authorization === 'session',
        'computerUse.authorization must be allowlist or session');
    check(typeof desktop?.enabled === 'boolean' && typeof desktop.permissions?.mouse === 'boolean'
        && typeof desktop.permissions.keyboard === 'boolean', 'computerUse flags must be boolean');
    check(Array.isArray(desktop.allowedSessions) && desktop.allowedSessions.every(
        id => typeof id === 'string' && isValidSessionId(id)),
        'computerUse.allowedSessions must list session IDs');
    check(desktop.authorization !== 'session' || desktop.allowedSessions.length === 0,
        'Remove computerUse.allowedSessions before enabling session authorization');
    const shots = desktop.screenshots;
    check(typeof shots?.directory === 'string' && !/[\0\r\n]/.test(shots.directory),
        'computerUse.screenshots.directory must be a single-line path');
    checkScreenshotRoot(shots.directory || (desktop.enabled ? config.dataDir : ''));
    for (const [field, value] of Object.entries({ frameTtlSeconds: desktop.frameTtlSeconds,
        ttlSeconds: shots.ttlSeconds, maxEdge: shots.maxEdge, maxFrames: shots.maxFrames, maxBytes: shots.maxBytes })) {
        check(Number.isSafeInteger(value) && value > 0 && value <= 2147483647,
            `computerUse ${field} must be a positive integer up to 2147483647`);
    }
    const tools = config.toolRequests;
    check(typeof tools?.host === 'string', 'toolRequests.host must be a string');
    check(Number.isInteger(tools?.port) && tools.port >= 0 && tools.port <= 65535,
        'toolRequests.port must be an integer between 0 and 65535');
    check(Number.isInteger(tools?.timeoutMs) && tools.timeoutMs > 0 && tools.timeoutMs <= 2147483647,
        'toolRequests.timeoutMs must be an integer between 1 and 2147483647');
    check(Number.isInteger(tools?.questionTimeoutMs) && tools.questionTimeoutMs >= 1000
        && tools.questionTimeoutMs <= 2147483647,
        'toolRequests.questionTimeoutMs must be an integer between 1000 and 2147483647');
    check(Number.isInteger(tools?.maxConnections) && tools.maxConnections > 0,
        'toolRequests.maxConnections must be a positive integer');
    check(port === 0 || tools.port === 0 || port !== tools.port,
        'toolRequests.port must differ from listen.port (unless either is 0)');
    check(typeof config.dataDir === 'string' && config.dataDir.length > 0,
        'dataDir must be a nonempty string');
    check(typeof config.panel?.token === 'string', 'panel.token must be a string');

    const editor = config.panel.editor;
    if (editor !== undefined) {
        check(isPlainObject(editor) && Object.keys(editor).every(key => key === 'command' || key === 'args'),
            'panel.editor must contain command and optional args');
        check(typeof editor.command === 'string' && editor.command.trim() && !editor.command.includes('\0'),
            'panel.editor.command must be a nonempty executable name or path');
        if (editor.args !== undefined) {
            check(Array.isArray(editor.args) && editor.args.every(arg => typeof arg === 'string' && !arg.includes('\0')),
                'panel.editor.args must be a list of strings');
            check(editor.args.filter(arg => arg === '{file}').length === 1,
                'panel.editor.args must contain exactly one {file} argument');
        }
    }

    const localOnly = ['127.0.0.1', '::1', 'localhost'].includes(config.listen.host);
    if (!localOnly && config.panel.token.length === 0) {
        throw new ConfigError(
            `listen.host ${config.listen.host} is not loopback: set panel.token, because a `
            + 'payload channel grants tool-approval authority (docs/core/worker-protocol.md)');
    }

    const worker = config.worker;
    check(typeof worker.bin === 'string' && worker.bin.length > 0, 'worker.bin must be a path');
    check(Array.isArray(worker.args), 'worker.args must be an array of strings');
    check(worker.args.every((value) => typeof value === 'string'),
        'worker.args must contain only strings');
    check(Number.isInteger(worker.threads) && worker.threads >= 1,
        'worker.threads must be a positive integer');
    check(typeof worker.connectHost === 'string', 'worker.connectHost must be a string');
    // A bare host, because it is pasted into a URL next to a port. Accepting
    // `http://host` here would produce `ws://http://host:8800/...` two layers
    // down, which is a confusing way to learn about a typo.
    check(worker.connectHost === '' || !/[/:?#\s]/.test(worker.connectHost),
        'worker.connectHost must be a bare host or address, without a scheme, port or path');
    if (worker.systemPromptFile !== undefined) {
        checkPromptFile(worker.systemPromptFile, 'worker.systemPromptFile');
    }
    check(Number.isSafeInteger(worker.autoCompactThreshold) && worker.autoCompactThreshold >= 0
        && worker.autoCompactThreshold <= 2147483647, 'worker.autoCompactThreshold must be an integer in 0..2147483647');
    check(Number.isSafeInteger(worker.maxAutoCompactions) && worker.maxAutoCompactions > 0
        && worker.maxAutoCompactions <= 2147483647, 'worker.maxAutoCompactions must be an integer in 1..2147483647');
    check(Number.isInteger(worker.maxExchanges) && worker.maxExchanges > 0,
        'worker.maxExchanges must be a positive integer');
    check(Number.isInteger(worker.eventCapacity) && worker.eventCapacity > 0,
        'worker.eventCapacity must be a positive integer');
    check(typeof worker.hubRemoteCall === 'boolean', 'worker.hubRemoteCall must be a boolean');
    check(Number.isInteger(worker.confirmationTimeoutMs) && worker.confirmationTimeoutMs > 0,
        'worker.confirmationTimeoutMs must be a positive integer');
    for (const key of ['payloadCapacity', 'signalCapacity', 'writeCapacity',
        'initialBackoffMs', 'maxBackoffMs', 'idleTimeoutSeconds', 'stopTimeoutMs',
        'sigtermGraceMs', 'sigkillGraceMs'] as const) {
        const value = worker[key];
        check(Number.isInteger(value) && value >= 0,
            `worker.${key} must be a nonnegative integer`);
    }
    check(worker.maxBackoffMs >= worker.initialBackoffMs,
        'worker.maxBackoffMs must be at least worker.initialBackoffMs');
    check(worker.stopTimeoutMs > 0, 'worker.stopTimeoutMs must be positive');
    check(worker.sigtermGraceMs > 0 && worker.sigkillGraceMs > 0,
        'worker.sigtermGraceMs and worker.sigkillGraceMs must be positive');
    check(worker.persistence?.backend === undefined || ['json', 'sqlite'].includes(worker.persistence.backend),
        'worker.persistence.backend must be json or sqlite');
    check(typeof worker.persistence?.enabled === 'boolean',
        'worker.persistence.enabled must be a boolean');
    const maxArchives = worker.memoryRetention?.maxArchives;
    check(Number.isSafeInteger(maxArchives) && maxArchives >= 0 && maxArchives <= 2147483647,
        'worker.memoryRetention.maxArchives must be an integer between 0 and 2147483647');

    check(isPlainObject(config.providerProfiles), 'providerProfiles must be an object');
    check(Object.keys(config.providerProfiles).length > 0,
        'providerProfiles must define at least one profile');
    for (const [name, profile] of Object.entries(config.providerProfiles)) {
        check(isPlainObject(profile), `providerProfiles.${name} must be an object`);
        check(typeof profile.plugin === 'string' || name.length > 0,
            `providerProfiles.${name}.plugin must be a string when present`);
        check(typeof profile.model === 'string' && profile.model.length > 0,
            `providerProfiles.${name}.model must be a nonempty string`);
    }

    check((LAUNCHER_KINDS as readonly string[]).includes(config.launcher?.kind),
        `launcher.kind must be one of ${LAUNCHER_KINDS.join(', ')}`);
    check((Array.isArray(config.launcher.command) && config.launcher.command.length > 0)
        || config.launcher.kind !== 'command',
    'launcher.command must be a nonempty template array for the command launcher');
    check(typeof config.launcher.cwd === 'string', 'launcher.cwd must be a string');
    check(typeof config.launcher.pidFile === 'string', 'launcher.pidFile must be a string');
    check(config.launcher.pidFile === '' || config.launcher.pidFile.startsWith('/'),
        'launcher.pidFile must be an absolute path');

    check(typeof config.mock?.enabled === 'boolean', 'mock.enabled must be a boolean');
    check((SCENARIOS as readonly string[]).includes(config.mock?.scenario),
        `mock.scenario must be one of ${SCENARIOS.join(', ')}`);
    check(Number.isInteger(config.mock?.slowMs) && config.mock.slowMs >= 0,
        'mock.slowMs must be a nonnegative integer');
    check(typeof config.mock?.toolCommand === 'string',
        'mock.toolCommand must be a string');
    check(config.mock.toolCommand === '' || config.mock.toolCommand.trim().length > 0,
        'mock.toolCommand must not be blank; leave it empty to use the default');
    if (config.mock.enabled) {
        check(typeof config.providerProfiles[config.mock.profile] === 'object',
            `mock.profile "${config.mock.profile}" is not a configured provider profile`);
    }

    const limits = config.limits;
    for (const key of ['transcriptEvents', 'transcriptBytes', 'logLines', 'logRingBytes',
        'logBytes', 'logFiles', 'maxMessageBytes'] as const) {
        const value = limits[key];
        check(Number.isInteger(value) && value > 0,
            `limits.${key} must be a positive integer`);
    }
    check(Number.isSafeInteger(limits.logRingBytes) && limits.logRingBytes >= MIN_LOG_RING_BYTES,
        `limits.logRingBytes must be a safe integer >= ${MIN_LOG_RING_BYTES}`
        + ' to retain a log preview and its truncation annotation');
    check(Number.isInteger(limits.confirmIdentityHoldMs) && limits.confirmIdentityHoldMs >= 0,
        'limits.confirmIdentityHoldMs must be a nonnegative integer');
    check(Number.isInteger(limits.pingIntervalMs) && limits.pingIntervalMs >= 0,
        'limits.pingIntervalMs must be a nonnegative integer');
    check(limits.confirmIdentityHoldMs < config.worker.confirmationTimeoutMs,
        'limits.confirmIdentityHoldMs must be shorter than worker.confirmationTimeoutMs');
    check(typeof config.forceKillProcessGroup === 'boolean',
        'forceKillProcessGroup must be a boolean');
    return config;
}

/** Recursively optional, for the parts of a configuration a caller may set. */
export type DeepPartial<T> = {
    [K in keyof T]?: T[K] extends readonly unknown[]
        ? T[K]
        : T[K] extends object
            ? DeepPartial<T[K]>
            : T[K];
};

/** What `loadConfig` accepts. */
export interface LoadConfigOptions {
    /** Configuration path; when omitted, search the selected persistent data root. */
    file?: string | undefined;
    /** Command-line overrides, already shaped like the configuration. */
    overrides?: DeepPartial<HubConfig>;
    /** Directory for override path resolution; defaults to the process cwd. */
    cwd?: string;
    /** Fail when no configuration file exists. */
    requireFile?: boolean;
}

/** What `loadConfig` returns. */
export interface LoadedConfig {
    config: HubConfig;
    file: string | null;
    baseDir: string;
    overrideDir: string;
}

/**
 * Load, merge, resolve, and validate the hub configuration.
 */
export function loadConfig({
    file,
    overrides = {},
    cwd = process.cwd(),
    requireFile = false,
}: LoadConfigOptions = {}): LoadedConfig {
    let selected = file ? resolve(cwd, file) : null;
    if (!selected) {
        for (const candidate of ['hub.config.jsonc', 'hub.config.json']) {
            const path = resolve(overrides.dataDir ? resolve(cwd, overrides.dataDir) : defaultConfig().dataDir, candidate);
            if (existsSync(path)) {
                selected = path;
                break;
            }
        }
    } else if (!existsSync(selected)) {
        throw new ConfigError(`configuration file not found: ${selected}`);
    }
    if (!selected && requireFile) {
        throw new ConfigError(`configuration file not found in the selected data directory`);
    }

    const baseDir = selected ? dirname(selected) : hubRoot;
    const fromFile = selected
        ? parseConfigText(readFileSync(selected, 'utf8'), selected)
        : {};

    // Installation defaults belong to the installation, even when omitted from
    // a user file. Only explicitly supplied paths are relative to that file.
    const defaults = defaultConfig();
    resolvePaths(defaults, hubRoot);
    const merged = mergeConfig(mergeConfig(defaults, fromFile), overrides);
    resolvePaths(merged, baseDir);
    // Override paths arrive from the command line: resolve them against cwd,
    // which is what a user typing `--data-dir ./x` expects.
    if (overrides.dataDir) merged.dataDir = resolveAgainst(cwd, overrides.dataDir);
    if (overrides.worker?.bin) merged.worker.bin = resolveAgainst(cwd, overrides.worker.bin);
    validateConfig(merged);
    return { config: merged, file: selected, baseDir, overrideDir: cwd };
}

/**
 * Project a resolved configuration into the first-run, user-editable document.
 * Keep connection/authentication controls visible. Other sections contain only
 * nondefault settings, including explicit CLI choices for legacy launchers or
 * mock mode; omission must not silently discard such choices on restart.
 * This is not a serializer for session ownership or immutable launch snapshots.
 */
export function startupConfigDocument(config: HubConfig): DeepPartial<HubConfig> {
    const current = validateConfig(structuredClone(config));
    const defaults = defaultConfig();
    resolvePaths(defaults, hubRoot);

    const differences = (value: unknown, baseline: unknown): unknown => {
        if (isPlainObject(value) && isPlainObject(baseline)) {
            const result: Record<string, unknown> = {};
            for (const [key, item] of Object.entries(value)) {
                const changed = differences(item, baseline[key]);
                if (changed !== undefined) result[key] = changed;
            }
            return Object.keys(result).length ? result : undefined;
        }
        return JSON.stringify(value) === JSON.stringify(baseline) ? undefined : value;
    };
    const changed = differences(current, defaults) as DeepPartial<HubConfig> | undefined;
    return {
        ...changed,
        listen: current.listen,
        dataDir: current.dataDir,
        panel: current.panel,
        toolRequests: current.toolRequests,
    };
}
