import { ManagementError, managedConfigPath, targetPaths } from './management.ts';
/**
 * @file worker process supervision.
 *
 * The hub owns worker lifetimes: it renders a configuration, spawns the
 * configured launcher, captures output, and stops the worker again. Two rules
 * shape everything here.
 *
 * **Stopping is protocol-first.** A graceful stop sends the worker
 * `{"type":"signal","data":{"operation":"shutdown"}}` and waits before using
 * the local platform's termination mechanism. That order is what makes an
 * orphaned worker controllable: a hub that restarted without its process table
 * can still stop a worker it can reach over the socket, and a launcher that
 * daemonized is still stoppable even though the spawned pid is meaningless.
 *
 * **A session lock is the worker's, not the hub's.** The worker takes an
 * exclusive `flock` on its session directory, so starting a second worker for a
 * running session fails inside the worker with a confusing message. The
 * supervisor therefore refuses to start a session whose recorded process is
 * still alive, and a restart always waits for the exit before spawning.
 */
import { serializeLaunchDocument, writeConfigFile } from '../configurations/store.ts';
import { randomUUID } from 'node:crypto';
import { captureStartup, resolvedStartupLaunch } from '../subagents/fork.ts';
import { sessionLaunch, launchEndpoints } from '../configurations/session.ts';
import { createLauncher } from './launcher.ts';
import { spawn } from 'node:child_process';
import { launchWindowsWorker, terminateWindowsProcess, windowsJobStatus, windowsJobStatusSync,
    windowsProcessStamp, windowsProcessStampSync } from './windows-process.ts';
import type { WindowsWorker } from './windows-process.ts';
import type { ChildProcess } from 'node:child_process';
import { createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, statSync }
    from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { LineSplitter, RingBuffer } from '../util/ring.ts';
import type { SplitLine } from '../util/ring.ts';
import { logPreview } from '../util/log-preview.ts';
import { BoundedWriter } from '../util/bounded-writer.ts';
import { matchesProcessLifecycle, processDocument, processLifecycle } from '../state/persist.ts';
import { renderSessionConfig, sessionDir, workerConfigPath } from './config-render.ts';
import { prepareSessionConfig, applyConfigurationSpec, missingPromptDiagnostic } from './config-file.ts';
import { normalizeSpec } from './spec.ts';
import { ManagedLauncher } from './managed-launcher.ts';
import { DockerPreflightError, preflightDockerTarget } from './docker-preflight.ts';
import { bindManagedSession, readManagedSession, prepareManagedSession, managedIdle,
    removeManagedSession, readManagedState, managedRecordPath,
    managedStartUnconfirmed, markManagedDispatch, bindManagedProcess, completeManagedDispatch,
    releaseManagedJob, defaultLocalManagement } from './managed-sessions.ts';
import type { ManagementPolicy, ManagedSessionRecord } from './managed-sessions.ts';
import type { NormalizedSpec } from './spec.ts';
import type { Launcher, InvocationContext } from './launcher.ts';
import type { LauncherInvocation, WorkerEndpoints } from './invocation.ts';
import type { Session, SessionRegistry } from '../state/registry.ts';
import type { HubConfig } from '../config.ts';
import type { Logger } from '../log.ts';
import type { ProcessDescription } from '../../shared/protocol.ts';

/** Process lifecycle as the panel sees it. */
export const PROCESS_STATE = {
    stopped: 'stopped',
    starting: 'starting',
    running: 'running',
    stopping: 'stopping',
    exited: 'exited',
    failed: 'failed',
} as const;

/** One process lifecycle state. */
export type ProcessState = (typeof PROCESS_STATE)[keyof typeof PROCESS_STATE];

export class SessionBusyError extends Error {}
const staleForceKill = { ok: false, code: 'stale_lifecycle', error: 'the confirmed worker lifecycle is no longer current' } as const;
const windowsCleanupMessage = 'wait for the previous Windows job to finish or force-kill its process group';

/** Delay between exit checks while waiting for a stop to complete. */
const EXIT_POLL_MS = 25;

/** How a stop ended. */
export interface StopResult {
    ok: boolean;
    how: string;
    forced: boolean;
    error?: string;
}

/**
 * How a start ended.
 *
 * `config` is the spec that was rendered, or the raw one when rendering was not
 * reached. It is optional because one refusal — "a worker is already running" —
 * happens before any spec is looked at, and has nothing to report.
 */
export interface StartResult {
    ok: boolean;
    pid?: number | undefined;
    error?: string | undefined;
    config?: unknown;
    /** Sanitized manager failure suitable for subagent status. */
    cause?: string;
}

/** The write side of a worker log. The adopted path substitutes a no-op. */
export interface LogStream {
    write(chunk: string): unknown;
    end(): unknown;
    readonly closed?: Promise<void>;
    readonly droppedRecords?: number;
    readonly failed?: boolean;
}

/**
 * Read field 22 (`starttime`) of `/proc/<pid>/stat`.
 *
 * Pids are reused, so a recorded pid alone is not proof that the process the
 * hub spawned is still the process it will signal. The boot-relative start
 * time, recorded at spawn, distinguishes them.
 *
 * On Windows the corresponding stamp is the native creation FILETIME.
 * @returns raw tick value, or null when unavailable.
 */
export function readProcessStartTime(pid: number): string | null {
    if (process.platform === 'win32') {
        const value = windowsProcessStampSync(pid);
        return value === 'gone' ? null : value;
    }
    try {
        return processStartTime(pid);
    } catch {
        return null;
    }
}

function processStartTime(pid: number): string | null {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const after = stat.slice(stat.lastIndexOf(')') + 1).trim();
    return after.split(/\s+/)[19] ?? null;
}

/** Match the foreground command recorded by Linux for a managed worker.
 * The portable package explicitly execs its loader (docker/musl-worker-launcher.sh). */
export function matchesLinuxWorkerCommand(proc: string, config: string, sessionId: string): boolean {
    let argv = readFileSync(`${proc}/cmdline`, 'utf8').split('\0');
    if (argv[1] === '--library-path') {
        const loader = readlinkSync(`${proc}/exe`);
        const root = dirname(dirname(loader));
        const lib = join(root, 'lib');
        if (!isAbsolute(loader) || loader !== join(lib, 'ld-musl-x86_64.so.1') || argv[0] !== loader
            || argv[2] !== lib || argv[3] !== join(root, 'bin', 'simplex_worker.bin')) return false;
        argv = argv.slice(3); // The worker ELF is argv[0] for the following checks.
    }
    return argv[1] === '--config' && argv[2] === config && argv[3] === '--session' && argv[4] === sessionId;
}

/** Pre-binding Linux snapshots did not tag the PID with its launch ID. Check
 * the live foreground command and its exclusive allocation lock in procfs.
 * A stale PID or a command still waiting to acquire that lock proves nothing. */
function ownsLegacyLinuxAllocation(pid: unknown, stamp: unknown, sessionId: string, managed: ManagedSessionRecord): boolean {
    if (process.platform !== 'linux' || typeof pid !== 'number' || processIdentity(pid, stamp) !== 'same') return false;
    const proc = `/proc/${pid}`;
    try {
        const config = managedConfigPath(managed.launcher.target, managed.reference.directory);
        if (!matchesLinuxWorkerCommand(proc, config, sessionId)) return false;
        const lock = join(managed.reference.directory, 'session.lock');
        const held = new RegExp(`^lock:\\s+\\d+: FLOCK\\s+ADVISORY\\s+WRITE\\s+${pid}\\s`, 'm');
        return readdirSync(`${proc}/fd`).some(fd => {
            try {
                return readlinkSync(`${proc}/fd/${fd}`) === lock && held.test(readFileSync(`${proc}/fdinfo/${fd}`, 'utf8'));
            } catch { return false; } // Another descriptor may have closed during enumeration.
        }) && processIdentity(pid, stamp) === 'same';
    } catch { return false; }
}

/** A confirmed missing or reused process releases its old identity. */
export function processIdentity(pid: unknown, startTime: unknown): 'same' | 'gone' | 'unknown' {
    if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0 || typeof startTime !== 'string'
        || !/^\d+$/.test(startTime)) return 'unknown';
    if (process.platform === 'win32') {
        const value = windowsProcessStampSync(pid);
        return value === null ? 'unknown' : value === startTime ? 'same' : 'gone';
    }
    if (process.platform !== 'linux') return 'unknown';
    try {
        const current = processStartTime(pid);
        return current === null ? 'unknown' : current === startTime ? 'same' : 'gone';
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return 'unknown';
        // Missing /proc entries can mean an unavailable/hidden procfs, not a
        // dead worker. Require kernel-confirmed absence before deleting data.
        try { process.kill(pid, 0); }
        catch (probe) { return (probe as NodeJS.ErrnoException).code === 'ESRCH' ? 'gone' : 'unknown'; }
        return 'unknown';
    }
}

/**
 * True when `pid` is the same process incarnation that was recorded.
 *
 * Without a recorded start time this fails closed: a pid alone cannot
 * distinguish the worker from an unrelated process that later reused it, and
 * the cost of being wrong is signalling a stranger.
 */
export function isSameProcess(pid: unknown, startTime: unknown): boolean {
    return processIdentity(pid, startTime) === 'same';
}

/** Sleep helper. */
function delay(ms: number): Promise<void> {
    return new Promise((resolve) => {
        const timer = setTimeout(resolve, ms);
        timer.unref?.();
    });
}

/** Read a pid from a pid file, or null when there is nothing usable in it. */
function readPidFile(path: string | null): number | null {
    if (!path) return null;
    try {
        const value = Number.parseInt(readFileSync(path, 'utf8').trim(), 10);
        return Number.isInteger(value) && value > 0 ? value : null;
    } catch {
        return null;
    }
}

/**
 * Trust a pid only while its recorded `/proc` start time still matches.
 *
 * Pids are reused, so a pid alone cannot distinguish the worker from an
 * unrelated process that later took its number. When no start time was recorded
 * — `/proc` is unavailable off Linux — the pid is used as-is rather than
 * refusing to stop a worker the hub did start.
 *
 * @returns the pid to signal, or null when nothing may be signalled.
 */
function verifiedTarget(
    record: ProcessRecord,
    pid: number | null,
    startTime: string | null,
    log: Logger,
): number | null {
    if (pid === null || !Number.isInteger(pid) || pid <= 0) return null;
    if (typeof startTime !== 'string' || startTime.length === 0) return process.platform === 'win32' ? null : pid;
    if (isSameProcess(pid, startTime)) return pid;
    log.warn(`session ${record.sessionId}: pid ${pid} is no longer the process recorded`
        + ' for it; refusing to signal it');
    return null;
}

/** Rotate a log file when it has grown past its budget. */
function rotateLog(path: string, { logBytes, logFiles }: { logBytes: number; logFiles: number }): void {
    try {
        if (!existsSync(path) || statSync(path).size < logBytes) return;
        for (let index = logFiles - 1; index >= 1; index -= 1) {
            const from = index === 1 ? path : `${path}.${index - 1}`;
            const to = `${path}.${index}`;
            if (existsSync(from)) renameSync(from, to);
        }
    } catch {
        // A failed rotation must not prevent the worker from starting.
    }
}

/** Everything `new ProcessRecord` needs. */
export interface ProcessRecordOptions {
    sessionId: string;
    lifecycleId: string;
    invocation: LauncherInvocation;
    logPath: string | null;
    logStream: LogStream;
    logs: RingBuffer<string>;
}

/** One supervised worker process, plus its captured output. */
export class ProcessRecord {
    stopPolicy?: Pick<HubConfig['worker'], 'stopTimeoutMs' | 'sigtermGraceMs' | 'sigkillGraceMs'>;
    /** Fence covering both output pipes and the optional disk writer. */
    ownedIo: Promise<void> = Promise.resolve();
    /** Remote CLI PIDs must never be mistaken for worker ownership. */
    managed: ManagedSessionRecord | null = null;
    readonly sessionId: string;
    readonly lifecycleId: string;
    state: ProcessState;
    pid: number | null;
    pidStartTime: string | null;
    windowsJob: string | null = null;
    startedAt: string;
    exitedAt: string | null;
    exitCode: number | null;
    signal: string | null;
    error: string | null;
    stopRequested: boolean;
    readonly command: string;
    readonly args: string[];
    readonly cwd: string;
    readonly pidFile: string | null;
    /**
     * Pid last read from `launcher.pidFile` and the `/proc` start time that was
     * observed for it. A daemonizing launcher's pid is not the pid the hub
     * spawned, so it has to be verified on its own terms.
     */
    pidFilePid: number | null;
    pidFileStartTime: string | null;
    processGroupKilled: boolean;
    readonly logPath: string | null;
    readonly logStream: LogStream;
    readonly logs: RingBuffer<string>;
    /** Independent decoder and partial-line state for each child output pipe. */
    readonly outputSplitters: LineSplitter[] = [];
    /** Content removed only from memory previews; never count annotations as content. */
    private logPreviewTruncatedBytes = 0;
    child: ChildProcess | null;
    /** True when this record was reconstructed from a previous hub run. */
    adopted: boolean;
    /** Interval watching an adopted process, when one was needed. */
    monitor: NodeJS.Timeout | null;
    readonly exited: Promise<ProcessRecord>;
    /** Assigned by the `exited` initializer below. */
    resolveExit!: (record: ProcessRecord) => void;

    constructor({ sessionId, lifecycleId, invocation, logPath, logStream, logs }: ProcessRecordOptions) {
        this.sessionId = sessionId;
        this.lifecycleId = lifecycleId;
        this.state = PROCESS_STATE.starting;
        this.pid = null;
        this.pidStartTime = null;
        this.startedAt = new Date().toISOString();
        this.exitedAt = null;
        this.exitCode = null;
        this.signal = null;
        this.error = null;
        this.stopRequested = false;
        this.command = invocation.command;
        this.args = invocation.args;
        this.cwd = invocation.cwd;
        this.pidFile = invocation.pidFile;
        this.pidFilePid = null;
        this.pidFileStartTime = null;
        this.processGroupKilled = false;
        this.logPath = logPath;
        this.logStream = logStream;
        this.logs = logs;
        this.child = null;
        this.adopted = false;
        this.monitor = null;
        this.exited = new Promise((resolve) => { this.resolveExit = resolve; });
    }

    /** Serializable description for the panel. */
    describe(): ProcessDescription {
        return {
            state: this.state,
            pid: this.pid,
            started_at: this.startedAt,
            exited_at: this.exitedAt,
            exit_code: this.exitCode,
            signal: this.signal,
            error: this.error,
            stop_requested: this.stopRequested,
            command: this.command,
            args: this.args,
            cwd: this.cwd,
            process_group_killed: this.processGroupKilled,
            ...(this.windowsJob && (this.state === PROCESS_STATE.exited || this.state === PROCESS_STATE.failed)
                ? { process_group_cleanup_pending: true } : {}),
            log_path: this.logPath,
            log_lines: this.logs.size,
            log_dropped: this.logs.dropped,
            log_truncated_bytes: this.logPreviewTruncatedBytes + this.outputSplitters.reduce(
                (total, splitter) => total + splitter.truncatedBytes, 0),
            file_log_dropped: this.logStream.droppedRecords ?? 0,
            file_log_failed: this.logStream.failed ?? false,
        };
    }

    /** Admit a useful bounded memory preview independently of the optional disk copy. */
    captureLine(line: string, details: SplitLine): void {
        const preview = logPreview(details.prefix, details.omittedBytes, this.logs.byteLimit);
        this.logPreviewTruncatedBytes += preview.truncatedBytes;
        this.logs.push(preview.text);
        this.logStream.write(`${line}\n`);
    }
}

/** Everything `WorkerSupervisor` needs. */
export interface WorkerSupervisorOptions {
    config: HubConfig;
    log: Logger;
    registry: SessionRegistry;
    launcher: Launcher;
    endpointsFor: (sessionId: string, token: string) => WorkerEndpoints;
    /** Resolved mock provider address, read lazily. */
    mockProvider?: (() => { baseUrl: string } | null) | undefined;
    onProcessChange?: ((session: Session, record: ProcessRecord) => void) | undefined;
}

/** Starts, observes, and stops worker processes. */
export class WorkerSupervisor {
    readonly config: HubConfig;
    readonly log: Logger;
    readonly registry: SessionRegistry;
    readonly launcher: Launcher;
    readonly endpointsFor: (sessionId: string, token: string) => WorkerEndpoints;
    readonly mockProvider: (() => { baseUrl: string } | null) | undefined;
    onProcessChange: ((session: Session, record: ProcessRecord) => void) | undefined;

    constructor({
        config, log, registry, launcher, endpointsFor, mockProvider, onProcessChange,
    }: WorkerSupervisorOptions) {
        this.config = config;
        this.log = log;
        this.registry = registry;
        this.launcher = launcher;
        this.endpointsFor = endpointsFor;
        this.mockProvider = mockProvider;
        this.onProcessChange = onProcessChange;
    }

    /** Serialize start and deletion across their new asynchronous manager calls. */
    private readonly pending = new Set<string>();
    private readonly pendingTasks = new Map<string, Promise<unknown>>();
    private shuttingDown = false;

    /** True when a worker process is believed to be alive for this session. */
    isRunning(session: Session): boolean {
        if (this.pending.has(session.id)) return true;
        const record = session.process as ProcessRecord | null;
        if (!record) return false;
        return record.state === PROCESS_STATE.starting
            || record.state === PROCESS_STATE.running
            || record.state === PROCESS_STATE.stopping;
    }

    /** Target configuration reference when managed; legacy Hub-local path otherwise. */
    configPathFor(sessionId: string): string {
        const record = readManagedSession(this.config, sessionId);
        return record ? managedConfigPath(record.launcher.target, record.reference.directory) : workerConfigPath(this.config, sessionId);
    }

    /** Installed by the family coordinator; freezes admission before any await. */
    cascade: ((session: Session, stopSelf: () => Promise<StopResult>, forceChildJobs?: boolean) => Promise<StopResult>) | undefined;
    hasChildJobs?: (session: Session) => boolean;
    beforeStart: ((session: Session) => void) | undefined;
    /** Family-owned reservations can outlive the process and still need its allocation. */
    removalBlocked: ((session: Session) => boolean) | undefined;

    /** Start a worker for a session. */
    async start(session: Session, rawSpec?: unknown): Promise<StartResult> {
        if (this.shuttingDown) return { ok: false, error: 'the supervisor is stopping' };
        if (this.isRunning(session)) {
            return { ok: false, error: 'a worker process is already running for this session' };
        }
        try {
            const previous = readManagedSession(this.config, session.id);
            if (previous && managedStartUnconfirmed(previous)) {
                return { ok: false, error: 'previous managed start is unconfirmed; cannot dispatch another worker' };
            }
        } catch {
            return { ok: false, error: 'cannot validate the managed allocation reference' };
        }
        this.pending.add(session.id);
        const task = this.startPrepared(session, rawSpec);
        this.pendingTasks.set(session.id, task);
        try { return await task; }
        finally { this.pending.delete(session.id); this.pendingTasks.delete(session.id); }
    }

    /** Called only while this session's local lifecycle admission is reserved. */
    private async startPrepared(session: Session, rawSpec?: unknown): Promise<StartResult> {
        if (this.hasChildJobs?.(session)) return { ok: false, error: windowsCleanupMessage };
        if (session.process?.windowsJob && await this.retainsWindowsJob(session)) {
            return { ok: false, error: windowsCleanupMessage };
        }
        this.beforeStart?.(session);
        session.closing = false;
        session.process = null;
        session.lifecycleId = randomUUID();
        const specSource: unknown = rawSpec ?? session.spec ?? {};
        const directory = sessionDir(this.config, session.id);
        // Filesystem failures are answered rather than thrown: this runs from a
        // panel WebSocket message, where a rejection would end the hub.
        try {
            mkdirSync(directory, { recursive: true });
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return { ok: false, error: `cannot create ${directory}: ${message}`,
                config: specSource };
        }
        let configPath = workerConfigPath(this.config, session.id);
        let managed: ManagedSessionRecord | null = null;
        let launchConfig = this.config;
        let launcher = this.launcher;
        let endpoints = this.endpointsFor(session.id, session.token);
        let launchSpec = specSource;
        let startupLaunch = null;
        let rendered: { spec: NormalizedSpec; document: unknown; migratedPrompt?: string };
        try {
            const saved = sessionLaunch(this.config, session.id);
            if (saved) {
                startupLaunch = saved.launch;
                launchConfig = saved.config;
                launcher = createLauncher({ config: launchConfig });
                endpoints = launchEndpoints(endpoints, saved.launch);
                launchSpec = { ...(specSource as object), threads: launchConfig.worker.threads, env: saved.launch.env ?? {}, extraArgs: [] };
            }
            managed = readManagedSession(this.config, session.id);
            if (!saved && !managed && !existsSync(configPath)
                && launchConfig.launcher.kind === 'simplex-worker' && !launchConfig.launcher.pidFile) {
                const initial = normalizeSpec(launchConfig, launchSpec);
                if (initial.persistence.enabled && initial.persistence.backend === 'sqlite') {
                    // Only a fresh native API session adopts the new default.
                    // Existing source files and custom commands retain their
                    // saved launcher/ownership semantics; never adopt old data.
                    const source = renderSessionConfig({ config: launchConfig,
                        sessionId: session.id, rawSpec: launchSpec, endpoints,
                        mock: this.mockProvider?.() });
                    managed = bindManagedSession(this.config, session.id,
                        defaultLocalManagement(launchConfig, initial.env),
                        JSON.stringify(source.document));
                }
            }
            if (saved?.launch.management || managed) {
                if (!saved) {
                    // Native API flags keep their original order when the
                    // command router replaces direct worker execution.
                    launchConfig = { ...launchConfig, worker: { ...launchConfig.worker,
                        args: [...launchConfig.launcher.args, ...launchConfig.worker.args] } };
                }
                const policy: ManagementPolicy = saved?.launch.management ?? {
                    ...managed!.launcher,
                    root: targetPaths(managed!.launcher.target).dirname(managed!.reference.directory),
                    timeoutMs: managed!.timeoutMs,
                };
                if (policy.target.kind === 'docker') {
                    // Read-only checks before binding the durable allocation record
                    // and before any target mutation. A failed check leaves the
                    // session unbound, so its configuration can still be edited.
                    await preflightDockerTarget({
                        target: policy.target,
                        executable: policy.executable,
                        cwd: policy.cwd,
                        env: { ...policy.env, ...(saved?.launch.env ?? {}) },
                        endpoints,
                    });
                }
                if (!managed) {
                    managed = bindManagedSession(this.config, session.id,
                        { ...policy, env: { ...policy.env, ...saved!.launch.env } },
                        readFileSync(configPath, 'utf8'));
                }
                const document = await prepareManagedSession(this.config, session.id, managed, endpoints, session.lifecycleId,
                    () => session.closing);
                const native = launchSpec as Partial<NormalizedSpec>;
                const spec = normalizeSpec(launchConfig, {
                    threads: saved ? launchConfig.worker.threads : native.threads,
                    env: {}, extraArgs: saved ? [] : native.extraArgs,
                });
                if (!saved) {
                    // Clean-fork captures the same manager policy even when
                    // the API request selected no configuration-library files.
                    startupLaunch = { launcher: launchConfig.launcher, management: {
                        ...managed.launcher, root: targetPaths(managed.launcher.target).dirname(managed.reference.directory),
                        timeoutMs: managed.timeoutMs,
                    } };
                }
                applyConfigurationSpec(spec, document);
                rendered = { spec, document };
                configPath = managedConfigPath(managed.launcher.target, managed.reference.directory);
            } else {
                rendered = prepareSessionConfig({
                    config: launchConfig,
                    sessionId: session.id,
                    rawSpec: launchSpec,
                    endpoints,
                    mock: this.mockProvider?.(),
                });
                if (rendered.migratedPrompt !== undefined) {
                    this.log.info(`session ${session.id}: replaced removed default prompt `
                        + `'${rendered.migratedPrompt}' with the deployed worker default`);
                }
            }
        } catch (error) {
            if (error instanceof DockerPreflightError) {
                this.log.warn(`session ${session.id}: docker preflight failed: ${error.message}`);
                // Raw CLI text may contain operator credentials; only an
                // explicitly enabled debug log receives the private detail.
                if (error.detail) {
                    this.log.debug(`session ${session.id}: docker preflight diagnostic: ${error.detail}`);
                }
                return { ok: false, error: `docker preflight failed: ${error.message}`, config: specSource };
            }
            const message = error instanceof Error ? error.message : String(error);
            return { ok: false, error: `cannot prepare session configuration: ${message}`,
                ...(error instanceof ManagementError ? { cause: error.message } : {}), config: specSource };
        }
        if (session.closing) return { ok: false, error: 'worker start cancelled' };
        // A local worker resolves the saved prompt against its own installation.
        // Answer with the remedy here instead of letting it fail with a bare
        // "cannot open file"; a managed worker owns a different filesystem.
        if (!managed && launcher.kind === 'simplex-worker') {
            const missingPrompt = missingPromptDiagnostic(rendered.spec, launchConfig);
            if (missingPrompt !== null) return { ok: false, error: missingPrompt, config: specSource };
        }
        session.spec = { ...session.spec, ...rendered.spec,
            // Profile credentials stay in launch.jsonc, not public session metadata.
            ...(launcher !== this.launcher ? { env: {} } : {}),
        };

        let invocation: LauncherInvocation;
        try {
            invocation = managed ? {
                ...new ManagedLauncher(managed.launcher).buildWorkerInvocation(managed.reference, configPath,
                    ['--session', session.id, '--threads', String(rendered.spec.threads),
                        ...launchConfig.worker.args, ...rendered.spec.extraArgs]),
                pidFile: null,
            } : launcher.buildInvocation({
                sessionId: session.id,
                spec: rendered.spec,
                configPath,
                sessionDir: directory,
                endpoints,
                token: session.token,
            } satisfies InvocationContext);
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return { ok: false, error: `cannot build the launcher invocation: ${message}`,
                config: session.spec };
        }

        try {
            const launch = resolvedStartupLaunch(launchConfig, startupLaunch, invocation.env);
            launch.worker!.threads = rendered.spec.threads;
            // Managed children use worker.args; legacy command builders use
            // launcher.args. Capture appended flags where that launcher reads them.
            if (managed) launch.worker!.args = [...launchConfig.worker.args, ...rendered.spec.extraArgs];
            else launch.launcher.args = [...launch.launcher.args, ...rendered.spec.extraArgs];
            // Managed capture is authoritative on the target. Legacy clean-fork
            // must not mistake a Hub-side source copy for that captured state.
            if (!managed) captureStartup(this.config, session, readFileSync(configPath, 'utf8'), launch);
            else {
                // Transport/CLI policy is Hub-owned; only worker configuration is
                // captured by the target manager. Both snapshots precede spawn.
                mkdirSync(join(directory, 'config'), { recursive: true, mode: 0o700 });
                writeConfigFile(join(directory, 'config', 'startup-launch.jsonc'), serializeLaunchDocument(launch));
            }
        } catch {
            return { ok: false, error: 'cannot capture authoritative startup snapshot' };
        }

        const logDirectory = join(directory, 'logs');
        try {
            mkdirSync(logDirectory, { recursive: true });
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return { ok: false, error: `cannot create ${logDirectory}: ${message}`,
                config: session.spec };
        }
        const logPath = join(logDirectory, 'worker.log');
        rotateLog(logPath, this.config.limits);
        const logs = new RingBuffer<string>({
            limit: this.config.limits.logLines,
            byteLimit: this.config.limits.logRingBytes,
            sizeOf: (line) => Buffer.byteLength(line, 'utf8'),
        });
        const logStream = new BoundedWriter({
            open: () => createWriteStream(logPath, { flags: 'a' }),
            omission: ({ records, bytes }) =>
                `[hub: omitted ${records} worker log records (${bytes} UTF-8 bytes)]\n`,
            onDrop: () => this.log.warn(`session ${session.id}: worker log records omitted`
                + ' from disk; see file_log_dropped'),
            onError: (error) => this.log.warn(
                `session ${session.id}: worker log disabled: ${error.message}`),
        });
        const record = new ProcessRecord({ sessionId: session.id, lifecycleId: session.lifecycleId, invocation, logPath, logStream, logs });
        record.stopPolicy = { ...launchConfig.worker };
        record.managed = managed;
        session.process = record;

        let child: ChildProcess;
        let windows: WindowsWorker | undefined;
        try {
            if (managed) markManagedDispatch(this.config, session.id, managed);
            if (process.platform === 'win32' && !invocation.pidFile && (!managed || managed.launcher.target.kind === 'local')) {
                windows = await launchWindowsWorker(invocation, session.lifecycleId);
                child = windows.owner;
                record.windowsJob = session.lifecycleId;
            } else {
                child = spawn(invocation.command, invocation.args, {
                    cwd: invocation.cwd,
                    env: { ...process.env, ...invocation.env },
                    detached: process.platform !== 'win32',
                    windowsHide: true,
                    stdio: ['ignore', 'pipe', 'pipe'],
                });
            }
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            if (managed) {
                try { completeManagedDispatch(this.config, session.id, managed); }
                catch { /* Keep uncertain journal state if completion cannot be saved. */ }
            }
            this.finish(record, { error: message });
            return { ok: false, error: `cannot spawn ${invocation.command}: ${message}`,
                config: session.spec };
        }

        record.child = child;
        if (child.pid === undefined) {
            const failure = await new Promise<Error>((resolve) => {
                child.once('error', resolve);
                // `error` is emitted on the next tick for a failed spawn; a
                // stray immediate resolve keeps this from hanging if it is not.
                setImmediate(() => resolve(new Error('spawn produced no process')));
            });
            if (managed) {
                try { completeManagedDispatch(this.config, session.id, managed); }
                catch { /* Keep uncertain journal state if completion cannot be saved. */ }
            }
            this.finish(record, { error: failure.message });
            return { ok: false, error: `cannot spawn ${invocation.command}: ${failure.message}`,
                config: session.spec };
        }
        record.pid = windows?.pid ?? child.pid;
        if (windows) record.pidStartTime = windows.stamp;
        if (process.platform !== 'win32') record.pidStartTime = readProcessStartTime(child.pid);

        for (const pipe of [child.stdout, child.stderr]) {
            if (!pipe) continue;
            const splitter = new LineSplitter((line, details) => record.captureLine(line, details));
            record.outputSplitters.push(splitter);
            pipe.on('data', (chunk: Buffer) => splitter.push(chunk));
            pipe.once('end', () => splitter.flush());
            pipe.once('close', () => splitter.flush());
        }
        const pipesClosed = Promise.all([child.stdout, child.stderr].map(pipe =>
            !pipe || pipe.closed ? Promise.resolve() : new Promise<void>(resolve => pipe.once('close', resolve))));
        record.ownedIo = pipesClosed.then(async () => { await logStream.closed; });
        let outputTimer: NodeJS.Timeout | null = null;
        const closeOutput = () => {
            if (outputTimer) clearTimeout(outputTimer);
            outputTimer = null;
            for (const splitter of record.outputSplitters) splitter.flush();
            child.stdout?.destroy();
            child.stderr?.destroy();
            logStream.end();
        };
        child.once('close', closeOutput);
        if (child.stdout?.closed && child.stderr?.closed) closeOutput();
        child.on('error', (error: Error) => {
            record.error = error.message;
            this.log.error(`session ${session.id}: worker process error: ${error.message}`);
        });
        const workerExited = (code: number | null, signal: NodeJS.Signals | null) => {
            if (managed && (managed.launcher.target.kind === 'local' || (code === 0 && signal === null))) {
                try { completeManagedDispatch(this.config, session.id, managed); }
                catch { this.log.warn(`session ${session.id}: cannot persist managed command completion; ownership remains unconfirmed`); }
            }
            // Exit can precede pipe EOF. Capture the remaining bytes before
            // closing the file, but do not wait forever for a descendant that
            // inherited stdout/stderr. The process lifecycle still ends at exit.
            outputTimer = setTimeout(closeOutput, 1000);
            outputTimer.unref();
            this.finish(record, { exitCode: code, signal, closeLog: false });
        };

        if (record.pid) record.state = PROCESS_STATE.running;
        if (managed && managed.launcher.target.kind === 'local' && record.pidStartTime) {
            const identity = processDocument(record);
            if (identity) {
                try { bindManagedProcess(this.config, session.id, managed, identity); }
                catch { this.log.warn('cannot persist managed process identity; retaining pending dispatch'); }
            }
        }
        if (windows) void windows.exited.then(code => workerExited(code, null));
        else child.once('exit', workerExited);
        if (process.platform === 'win32' && !windows) {
            // Register exit handlers first; querying the creation time must not
            // stall the Hub or resurrect a worker that exited during startup.
            const stamp = await windowsProcessStamp(child.pid);
            if (stamp !== 'gone' && child.exitCode === null && child.signalCode === null) record.pidStartTime = stamp;
        }
        this.log.info(
            `session ${session.id}: started ${invocation.command} (pid ${record.pid})`);
        this.notify(session, record);
        return { ok: true, pid: record.pid, config: session.spec };
    }

    /** Managed inspection has no Hub-side byte limit or target filesystem fallback. */
    async managedSnapshot(session: Session): Promise<{ state: unknown; readable: string | null; backend: string } | null> {
        const record = readManagedSession(this.config, session.id);
        if (record) return readManagedState(record);
        const saved = sessionLaunch(this.config, session.id);
        const freshNative = !saved && !existsSync(workerConfigPath(this.config, session.id))
            && this.config.launcher.kind === 'simplex-worker' && !this.config.launcher.pidFile;
        const policy = freshNative ? normalizeSpec(this.config, session.spec).persistence : null;
        if (saved?.launch.management || (policy?.enabled && policy.backend === 'sqlite')) {
            throw new Error('managed allocation has not been prepared; start the worker first');
        }
        return null;
    }

    /** Managed deletion is fenced on the target, including starts not yet holding a lease. */
    deletionBusy(session: Session): boolean {
        return this.pending.has(session.id) || session.connected
            || this.removalBlocked?.(session) === true
            || (this.isRunning(session) && !existsSync(managedRecordPath(this.config, session.id)));
    }

    /** The root can be terminal while its named job still owns descendants.
     * A failed probe keeps the only cleanup identity available for retry. */
    async retainsWindowsJob(session: Session): Promise<boolean> {
        const record = session.process as ProcessRecord | null;
        if (!record?.windowsJob) return false;
        if (record.state !== PROCESS_STATE.exited && record.state !== PROCESS_STATE.failed) return true;
        if (!record.pid || !record.pidStartTime) return true;
        const status = await windowsJobStatus(record.pid, record.pidStartTime, record.windowsJob);
        if (status !== 'empty' && status !== 'absent') return true;
        this.releaseWindowsJob(session, record);
        return false;
    }

    private releaseWindowsJob(session: Session, record: ProcessRecord): void {
        if (!record.windowsJob) return;
        if (record.managed) {
            try { releaseManagedJob(this.config, session.id, record.managed, record.windowsJob); }
            catch { this.log.warn('cannot persist Windows job retirement; it will be checked again during recovery'); }
        }
        record.windowsJob = null;
        if (record.monitor && (record.state === PROCESS_STATE.exited || record.state === PROCESS_STATE.failed)) {
            clearInterval(record.monitor);
            record.monitor = null;
        }
        if (!this.shuttingDown && session.process === record) this.notify(session, record);
    }

    /** A live owner waits for its last descendant. After a Hub restart there
     * is no ChildProcess handle, so watch the retained job directly. */
    private watchRetainedJob(session: Session, record: ProcessRecord): void {
        const watch = () => {
            if (this.shuttingDown || !record.windowsJob || record.monitor || session.process !== record) return;
            let probing = false;
            const probe = async () => {
                if (this.shuttingDown || session.process !== record) {
                    if (record.monitor) clearInterval(record.monitor);
                    record.monitor = null;
                    return;
                }
                if (probing) return;
                probing = true;
                try { await this.retainsWindowsJob(session); }
                finally { probing = false; }
            };
            record.monitor = setInterval(probe, 2000);
            record.monitor.unref();
            void probe();
        };
        if (record.child && record.child.exitCode === null && record.child.signalCode === null) record.child.once('close', watch);
        else watch();
    }

    /** Keep local admission reserved until target removal AND local deletion finish. */
    async removeStorage(session: Session, removeLocal: () => void): Promise<void> {
        if (this.deletionBusy(session)) throw new SessionBusyError('session is busy; stop and disconnect the worker and finish descendant cleanup');
        this.pending.add(session.id);
        const wasClosing = session.closing;
        session.closing = true;
        const task = (async () => {
            if (session.process?.windowsJob && await this.retainsWindowsJob(session)) throw new SessionBusyError(windowsCleanupMessage);
            const record = readManagedSession(this.config, session.id);
            if (record) {
                await removeManagedSession(this.config, session.id, record);
                // The retired allocation now rejects delayed workers. Only at
                // this point may we retire a still-running local transport.
                if (record.launcher.target.kind !== 'local') (session.process as ProcessRecord | null)?.child?.kill('SIGKILL');
            }
            removeLocal();
        })();
        this.pendingTasks.set(session.id, task);
        try { await task; }
        catch (error) {
            // A failed removal must leave the session startable/deletable again.
            session.closing = wasClosing;
            throw error;
        }
        finally { this.pending.delete(session.id); this.pendingTasks.delete(session.id); }
    }

    /** Record process termination and release per-process resources. */
    finish(
        record: ProcessRecord,
        { exitCode = null, signal = null, error = null, closeLog = true, confirmedGone = false }:
        {
            exitCode?: number | null;
            signal?: string | null;
            error?: string | null;
            closeLog?: boolean;
            confirmedGone?: boolean;
        },
    ): void {
        if (record.state === PROCESS_STATE.exited || record.state === PROCESS_STATE.failed) return;
        if (record.adopted && record.managed?.launcher.target.kind === 'local' && confirmedGone) {
            try { completeManagedDispatch(this.config, record.sessionId, record.managed); }
            catch { this.log.warn(`session ${record.sessionId}: cannot persist adopted worker completion`); }
        }
        record.exitedAt = new Date().toISOString();
        record.exitCode = exitCode;
        record.signal = signal;
        if (error) record.error = error;
        record.state = error || (!record.stopRequested && ((exitCode !== 0 && exitCode !== null) || signal !== null))
            ? PROCESS_STATE.failed
            : PROCESS_STATE.exited;
        if (record.managed && record.managed.launcher.target.kind !== 'local'
            && managedStartUnconfirmed(record.managed)) {
            record.state = PROCESS_STATE.failed;
            record.error = 'managed start outcome is unconfirmed; transport exit is not worker completion';
        }
        try {
            if (closeLog) record.logStream.end();
        } catch { /* already closed */ }
        // `finish` is reachable from paths an adopted record's own monitor does
        // not own, so the interval is released here rather than only there.
        if (record.monitor) {
            clearInterval(record.monitor);
            record.monitor = null;
        }
        record.resolveExit(record);
        this.log.info(
            `session ${record.sessionId}: worker process ${record.state}`
            + ` (${signal ? `signal ${signal}` : `code ${exitCode}`})`);
        const session = this.registry.get(record.sessionId);
        if (session && session.process === record) {
            if (record.windowsJob) this.watchRetainedJob(session, record);
            this.notify(session, record);
        }
    }

    /** Wait for a record to reach a terminal state. */
    async waitForExit(record: ProcessRecord, timeoutMs: number): Promise<boolean> {
        if (record.managed && record.managed.launcher.target.kind !== 'local') {
            const until = Date.now() + timeoutMs;
            do {
                const idle = await managedIdle(record.managed,
                    Math.max(1, Math.min(record.managed.timeoutMs, until - Date.now())));
                if (idle && !managedStartUnconfirmed(record.managed)) {
                    // It is now safe to retire our transport too; this is not
                    // escalation against an unverified remote worker PID.
                    if (record.child && record.child.exitCode === null && record.child.signalCode === null) {
                        record.child.kill('SIGKILL');
                    }
                    this.finish(record, { exitCode: null });
                    return true;
                }
                if (Date.now() >= until) return false;
                await delay(Math.min(250, Math.max(1, until - Date.now())));
            } while (true);
        }
        if (record.state === PROCESS_STATE.exited || record.state === PROCESS_STATE.failed) return true;
        if (record.adopted) {
            const until = Date.now() + timeoutMs;
            do {
                if (await this.adoptedExited(record)) {
                    this.finish(record, { exitCode: null, confirmedGone: true });
                    return true;
                }
                if (Date.now() >= until) return false;
                await delay(Math.min(EXIT_POLL_MS, Math.max(1, until - Date.now())));
            } while (true);
        }
        const outcome = await Promise.race([
            record.exited.then(() => true),
            delay(timeoutMs).then(() => false),
        ]);
        return outcome;
    }

    /** Send a signal to the worker process (or its pid file when declared). */
    signalProcess(
        record: ProcessRecord,
        signal: NodeJS.Signals,
        { processGroup = false }: { processGroup?: boolean } = {},
    ): boolean {
        if (record.managed && record.managed.launcher.target.kind !== 'local') return false;
        if (process.platform === 'win32') {
            if (processGroup || record.windowsJob || record.pidFile || !record.child || record.child.exitCode !== null
                || record.child.signalCode !== null) return false;
            return record.child.kill(signal);
        }
        const pid = this.targetPid(record);
        if (!pid) {
            this.log.warn(`session ${record.sessionId}: ${signal} not sent: no verified pid to signal`);
            return false;
        }
        try {
            if (processGroup) {
                process.kill(-pid, signal);
                record.processGroupKilled = true;
            } else {
                process.kill(pid, signal);
            }
            return true;
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            this.log.warn(`session ${record.sessionId}: ${signal} failed: ${message}`);
            return false;
        }
    }

    /**
     * Pid that signals should target, or null when nothing may be signalled.
     *
     * A launcher that daemonizes writes its real pid to `launcher.pidFile`; the
     * pid the hub spawned would then name a short-lived wrapper. Either
     * candidate is signalled only while its `/proc` start time still matches
     * what was recorded, so a stale pid file cannot become a signal to whoever
     * reused the pid.
     */
    targetPid(record: ProcessRecord): number | null {
        const declared = readPidFile(record.pidFile);
        if (declared === null) {
            return verifiedTarget(record, record.pid, record.pidStartTime, this.log);
        }
        if (declared !== record.pidFilePid) {
            // First sighting of this pid: record which incarnation it is.
            record.pidFilePid = declared;
            record.pidFileStartTime = readProcessStartTime(declared);
        }
        return verifiedTarget(record, declared, record.pidFileStartTime, this.log);
    }

    /**
     * Stop a worker: protocol first, then SIGTERM, then SIGKILL.
     */
    async stop(session: Session, options: { timeoutMs?: number; processGroup?: boolean } = {}): Promise<StopResult> {
        if (this.pending.has(session.id)) return { ok: false, how: 'management-busy', forced: false };
        return this.cascade ? this.cascade(session, () => this.stopProcess(session, options))
            : this.stopProcess(session, options);
    }

    /** Internal transport/process stop; family coordination wraps the public entry. */
    async stopProcess(
        session: Session,
        { timeoutMs = (session.process as ProcessRecord | null)?.stopPolicy?.stopTimeoutMs ?? this.config.worker.stopTimeoutMs, processGroup }:
        { timeoutMs?: number; processGroup?: boolean } = {},
    ): Promise<StopResult> {
        const record = session.process as ProcessRecord | null;
        if (!record) {
            const managed = readManagedSession(this.config, session.id);
            if (!managed) return { ok: true, how: 'not-started', forced: false };
            if (session.kind === 'headless' && !managedStartUnconfirmed(managed)) {
                // No dispatch (or confirmed completion). Target removal still
                // takes the exclusive lease and fences delayed preparations.
                return { ok: true, how: 'managed-not-dispatched', forced: false };
            }
            const connection = session.connection as { requestShutdown(): unknown } | null;
            connection?.requestShutdown();
            const until = Date.now() + timeoutMs;
            do {
                const idle = await managedIdle(managed, Math.max(1, Math.min(managed.timeoutMs, until - Date.now())));
                if (idle && !managedStartUnconfirmed(managed)) {
                    return { ok: true, how: 'manager-idle', forced: false };
                }
                if (Date.now() >= until) return { ok: false, how: 'managed-ownership-unconfirmed', forced: false };
                await delay(Math.min(250, Math.max(1, until - Date.now())));
            } while (true);
        }
        if ((record.state === PROCESS_STATE.exited || record.state === PROCESS_STATE.failed)
            && (!record.managed || record.managed.launcher.target.kind === 'local')) {
            return { ok: true, how: 'already-exited', forced: false };
        }
        record.stopRequested = true;
        record.state = PROCESS_STATE.stopping;
        this.notify(session, record);

        const connection = session.connection as
            { isOpen: boolean; requestShutdown(): { ok: boolean; error?: string } } | null;
        if (connection?.isOpen) {
            const sent = connection.requestShutdown();
            if (!sent.ok) this.log.warn(`session ${session.id}: shutdown signal not sent: ${sent.error}`);
        }
        if (await this.waitForExit(record, timeoutMs)) {
            return { ok: true, how: 'shutdown-signal', forced: false };
        }

        if (record.managed && record.managed.launcher.target.kind !== 'local') {
            return { ok: false, how: 'remote-ownership-unconfirmed', forced: false };
        }

        if (process.platform === 'win32') {
            this.log.warn(`session ${session.id}: protocol shutdown timed out; terminating local Windows worker`);
            return this.stopWindowsProcess(record, processGroup ?? this.config.forceKillProcessGroup);
        }
        this.log.warn(`session ${session.id}: graceful stop timed out; sending SIGTERM`);
        this.signalProcess(record, 'SIGTERM');
        if (await this.waitForExit(record, record.stopPolicy?.sigtermGraceMs ?? this.config.worker.sigtermGraceMs)) {
            return { ok: true, how: 'sigterm', forced: true };
        }

        const group = processGroup ?? this.config.forceKillProcessGroup;
        this.log.warn(
            `session ${session.id}: SIGTERM ignored; sending SIGKILL`
            + (group ? ' to the process group' : ''));
        this.signalProcess(record, 'SIGKILL', { processGroup: group });
        const exited = await this.waitForExit(record, record.stopPolicy?.sigkillGraceMs ?? this.config.worker.sigkillGraceMs);
        if (!exited) {
            this.log.error(`session ${session.id}: worker did not exit after SIGKILL`);
        }
        return { ok: exited, how: group ? 'sigkill-process-group' : 'sigkill', forced: true };
    }

    /** Stop and start again, waiting for the session lock to be released. */
    async restart(session: Session, rawSpec?: unknown): Promise<StartResult & { stop?: string }> {
        const stopped = await this.stop(session);
        if (!stopped.ok) {
            return { ok: false, error: `could not stop the previous worker (${stopped.how})`,
                config: session.spec };
        }
        // The next worker takes the session lock; the previous owner releases it
        // when its process exits, which has just been observed.
        const started = await this.start(session, rawSpec);
        return { ...started, stop: stopped.how };
    }

    /**
     * Kill a stuck worker outright.
     *
     * This is the panel's explicit dangerous action: it skips the protocol and
     * SIGTERM, and by default kills the process group, which also reaches
     * descendants the worker itself would not have promised to terminate.
     */
    async forceKill(session: Session, lifecycleId: unknown, options: { processGroup?: boolean } = {}):
        Promise<StopResult | { ok: false; error: string; code?: 'invalid_lifecycle' | 'stale_lifecycle' }> {
        if (typeof lifecycleId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(lifecycleId)) {
            return { ok: false, code: 'invalid_lifecycle', error: 'force-kill requires the confirmed lifecycle_id' };
        }
        const target = session.process;
        const current = () => this.registry.get(session.id) === session && session.lifecycleId === lifecycleId
            && session.process === target && (!target?.lifecycleId || target.lifecycleId === lifecycleId);
        if (!current()) return staleForceKill;
        if (this.pending.has(session.id)) return { ok: false, error: 'session management is in progress' };
        const forceChildJobs = process.platform === 'win32' && options.processGroup !== false;
        if (!target && !(forceChildJobs && this.hasChildJobs?.(session))) {
            return { ok: false, error: 'no worker process is recorded for this session' };
        }
        const stopSelf = async () => current() ? this.forceKillProcess(session, options)
            : { ok: false, how: 'stale-lifecycle', forced: false };
        const result = await (this.cascade ? this.cascade(session, stopSelf, forceChildJobs) : stopSelf());
        return result.how === 'stale-lifecycle' ? staleForceKill : result;
    }

    async forceKillProcess(
        session: Session,
        { processGroup = true }: { processGroup?: boolean } = {},
    ): Promise<StopResult> {
        const record = session.process as ProcessRecord | null;
        if (!record) {
            // A reconnected worker can outlive both the Hub and its last saved PID.
            // Only evidence for this launch can settle the root during family cleanup.
            if (!session.connected) {
                try {
                    const managed = readManagedSession(this.config, session.id);
                    const launch = managed?.lifecycle;
                    if (managed?.launcher.target.kind === 'local' && launch?.id === session.lifecycleId
                        && !(processGroup && launch.process?.windows_job)) {
                        if (launch.dispatch === 'completed') return { ok: true, how: 'already-exited', forced: false };
                        if (launch.dispatch === 'prepared') return { ok: true, how: 'managed-not-dispatched', forced: false };
                    }
                } catch { this.log.warn(`session ${session.id}: cannot verify managed dispatch for force-kill`); }
            }
            return { ok: false, how: 'termination-unconfirmed', forced: false,
                error: 'Worker termination is unconfirmed. No verified process record is available for this launch.' };
        }
        if ((record.state === PROCESS_STATE.exited || record.state === PROCESS_STATE.failed)
            && (!record.managed || record.managed.launcher.target.kind === 'local') && !(processGroup && record.windowsJob)) {
            return { ok: true, how: 'already-exited', forced: false };
        }
        if (record.managed && record.managed.launcher.target.kind !== 'local') {
            return { ok: false, how: 'remote-force-kill-unsupported', forced: false };
        }
        record.stopRequested = true;
        if (process.platform === 'win32') return this.stopWindowsProcess(record, processGroup);
        this.signalProcess(record, 'SIGKILL', { processGroup });
        const exited = await this.waitForExit(record, record.stopPolicy?.sigkillGraceMs ?? this.config.worker.sigkillGraceMs);
        return {
            ok: exited,
            how: processGroup ? 'sigkill-process-group' : 'sigkill',
            forced: true,
        };
    }

    private async stopWindowsProcess(record: ProcessRecord, tree: boolean): Promise<StopResult> {
        // A daemonizing wrapper may have exited before its pid file appears.
        // Only the directly supervised foreground process has a bound identity.
        if (record.pidFile || !record.pid) return { ok: false, how: 'unverified-process', forced: false };
        if (tree && !record.windowsJob) return { ok: false, how: 'unverified-process-group', forced: false };
        const result = !tree && record.child && !record.windowsJob
            ? (this.signalProcess(record, 'SIGKILL') ? 'sent' : 'unknown')
            : await terminateWindowsProcess(record.pid, record.pidStartTime, tree ? record.windowsJob! : undefined);
        const exited = await this.waitForExit(record, record.stopPolicy?.sigkillGraceMs ?? this.config.worker.sigkillGraceMs);
        if (tree && exited && (result === 'sent' || result === 'absent')) {
            if (result === 'sent') record.processGroupKilled = true;
            const session = this.registry.get(record.sessionId);
            if (session) this.releaseWindowsJob(session, record);
        }
        if (result !== 'sent') {
            if (exited && (!tree || result === 'absent')) return { ok: true, how: 'already-exited', forced: false };
            return { ok: false, how: 'termination-unconfirmed', forced: false };
        }
        return { ok: exited, how: tree ? 'windows-process-tree' : 'windows-terminate', forced: true };
    }

    private async adoptedExited(record: ProcessRecord): Promise<boolean> {
        if (process.platform !== 'win32') return processIdentity(record.pid, record.pidStartTime) === 'gone';
        if (!record.pid || !record.pidStartTime) return false;
        const current = await windowsProcessStamp(record.pid);
        return current !== null && current !== record.pidStartTime;
    }

    /** Capture the tail of a session's captured worker output. */
    logs(session: Session, { limit }: { limit?: number } = {}): string[] {
        const lines = (session.process as ProcessRecord | null)?.logs?.toArray() ?? [];
        return typeof limit === 'number' && limit > 0 ? lines.slice(-limit) : lines;
    }

    /**
     * Adopt a process recorded by a previous hub run, or settle a confirmed
     * local exit when its saved lifecycle matches the pending dispatch.
     *
     * `stored` is the persisted record (snake_case), not a live ProcessRecord:
     * this is the one place the hub reconstructs supervision from disk, so the
     * value is validated rather than trusted.
     */
    adopt(session: Session, stored: unknown, managed?: ManagedSessionRecord | null): boolean {
        if (typeof stored !== 'object' || stored === null) return false;
        const entry = stored as Record<string, unknown>;
        if (managed === undefined) {
            try { managed = readManagedSession(this.config, session.id); }
            catch { return false; }
        }
        let boundLifecycle = processLifecycle(entry);
        if (!matchesProcessLifecycle(entry, session.lifecycleId, true)) return false;
        const pending = managed && managedStartUnconfirmed(managed) ? managed : null;
        const localPending = pending?.launcher.target.kind === 'local' ? pending : null;
        const migrate = localPending && boundLifecycle === undefined;
        if (localPending) {
            if (session.lifecycleId !== localPending.lifecycle!.id) return false;
            if (migrate) {
                if (localPending.lifecycle!.dispatch !== 'pending' || entry.pid_file !== null
                    || (entry.state !== PROCESS_STATE.running && entry.state !== PROCESS_STATE.stopping)
                    || !ownsLegacyLinuxAllocation(entry.pid, entry.pid_start_time, session.id, localPending)) return false;
                boundLifecycle = session.lifecycleId;
            } else if (boundLifecycle !== session.lifecycleId) return false;
        }
        const job = process.platform === 'win32' && (!managed || managed.launcher.target.kind === 'local')
            && typeof entry.windows_job === 'string' && typeof entry.pid === 'number' && entry.pid > 0
            && typeof entry.pid_start_time === 'string' && /^\d+$/.test(entry.pid_start_time) ? entry.windows_job : null;
        const terminal = entry.state === PROCESS_STATE.exited || entry.state === PROCESS_STATE.failed;
        if (terminal && !job && !pending) return false;
        const status = job ? windowsJobStatusSync(entry.pid as number, entry.pid_start_time as string, job) : null;
        const identity = status === 'running' ? 'same' : status === 'retained' ? 'gone' : processIdentity(entry.pid, entry.pid_start_time);
        if (migrate && identity !== 'same') return false;
        const cleanup = status === 'retained' || (status === 'unknown' && (identity === 'gone' || (terminal && identity === 'unknown')));
        const unconfirmed = status === 'unknown' && !terminal && identity === 'unknown';
        if (localPending && identity === 'gone') {
            try { completeManagedDispatch(this.config, session.id, localPending); }
            catch { this.log.warn(`session ${session.id}: cannot persist recovered dispatch completion`); }
        }
        if (job && managed && identity === 'gone' && (status === 'absent' || status === 'empty')) {
            try { releaseManagedJob(this.config, session.id, managed, job); }
            catch { this.log.warn('cannot persist recovered Windows job retirement'); }
        }
        const remoteManaged = pending !== null && pending.launcher.target.kind !== 'local';
        if (identity !== 'same' && !remoteManaged && !cleanup && !unconfirmed) return false;
        // A verified legacy orphan can predate session launch IDs. Allocate
        // its first control ID without using it as proof of a pending dispatch.
        if (!session.lifecycleId && !managed && identity === 'same') session.lifecycleId = randomUUID();
        const record = new ProcessRecord({
            sessionId: session.id,
            lifecycleId: boundLifecycle ?? '',
            invocation: {
                command: typeof entry.command === 'string' ? entry.command : '',
                args: Array.isArray(entry.args) ? entry.args as string[] : [],
                cwd: typeof entry.cwd === 'string' ? entry.cwd : '',
                pidFile: typeof entry.pid_file === 'string' ? entry.pid_file : null,
                // Never read for an adopted record: there is no environment to
                // spawn with, only a process that already exists.
                env: {},
            },
            logPath: typeof entry.log_path === 'string' ? entry.log_path : null,
            logStream: { write() {}, end() {} },
            logs: new RingBuffer<string>({
                limit: this.config.limits.logLines,
                byteLimit: this.config.limits.logRingBytes,
                sizeOf: (line) => Buffer.byteLength(line, 'utf8'),
            }),
        });
        record.managed = managed;
        record.pid = typeof entry.pid === 'number' ? entry.pid : null;
        record.pidStartTime = typeof entry.pid_start_time === 'string' ? entry.pid_start_time : null;
        record.windowsJob = job;
        record.startedAt = typeof entry.started_at === 'string' ? entry.started_at : record.startedAt;
        record.state = remoteManaged || unconfirmed ? PROCESS_STATE.stopping : PROCESS_STATE.running;
        if (cleanup) {
            record.state = entry.state === PROCESS_STATE.failed ? PROCESS_STATE.failed : PROCESS_STATE.exited;
            record.resolveExit(record);
        }
        if (remoteManaged) record.error = 'managed start outcome is unconfirmed';
        if (unconfirmed) record.error = 'Windows job ownership is unconfirmed';
        record.adopted = true;
        try { record.stopPolicy = sessionLaunch(this.config, session.id)?.config.worker ?? this.config.worker; }
        catch { this.log.warn(`session ${session.id}: cannot read saved stop policy; using Hub defaults`); }
        record.stopRequested = !cleanup && entry.state === PROCESS_STATE.stopping;
        if (migrate && localPending) {
            const binding = processDocument(record);
            if (!binding) return false;
            try { bindManagedProcess(this.config, session.id, localPending, binding); }
            catch { this.log.warn(`session ${session.id}: could not bind the verified legacy worker`); return false; }
        }
        // The exit of a process this hub did not spawn can only be observed by
        // polling; it is rare and cheap enough to justify keeping the panel
        // honest about a worker that dies while the hub is running.
        if (!remoteManaged && !cleanup && typeof record.pidStartTime === 'string' && record.pidStartTime.length > 0) {
            let probing = false;
            record.monitor = setInterval(async () => {
                if (probing) return;
                probing = true;
                try {
                    if (await this.adoptedExited(record)) this.finish(record, { confirmedGone: true });
                } finally { probing = false; }
            }, 2000);
            // Inside the guard: an unconditional unref would throw whenever the
            // monitor was never created.
            record.monitor.unref?.();
        }
        session.process = record;
        if (cleanup) this.watchRetainedJob(session, record);
        this.log.info(cleanup ? `session ${session.id}: retained the Windows job for descendant cleanup` : remoteManaged
            ? `session ${session.id}: restored unconfirmed managed lifecycle`
            : `session ${session.id}: adopted worker pid ${record.pid} from a previous hub run`);
        return true;
    }

    /** Prefer the allocation's bound process if publication was interrupted.
     * Return correlated family stop intent even if the root has already gone. */
    restoreProcess(session: Session, stored: unknown, managed = readManagedSession(this.config, session.id)): boolean {
        const lifecycle = managed?.lifecycle;
        if (lifecycle?.process) {
            const bound = lifecycle.process;
            const entry = stored as Record<string, unknown> | null;
            if (!entry || processLifecycle(entry) !== bound.lifecycle_id || session.lifecycleId !== bound.lifecycle_id
                || entry.pid !== bound.pid || entry.pid_start_time !== bound.pid_start_time || entry.windows_job !== bound.windows_job) {
                stored = bound;
            }
            session.lifecycleId = lifecycle.id;
        }
        const entry = stored as Record<string, unknown> | null;
        const resumeStop = entry?.state === PROCESS_STATE.stopping
            && matchesProcessLifecycle(entry, session.lifecycleId, managed?.launcher.target.kind !== 'local')
            && (!lifecycle || lifecycle.id === session.lifecycleId);
        if (stored) this.adopt(session, stored, managed);
        if (!managed || !managedStartUnconfirmed(managed)) return resumeStop;
        session.lifecycleId = managed.lifecycle!.id;
        // A matching local process was already adopted above. It remains
        // supervised and can reconnect normally; pending means running here.
        if (session.process && managed.launcher.target.kind === 'local' && this.isRunning(session)) {
            return resumeStop || (session.process as ProcessRecord).stopRequested;
        }
        session.closing = true;
        if (!session.process && managed.launcher.target.kind !== 'local') {
            const invocation = new ManagedLauncher(managed.launcher).buildWorkerInvocation(
                managed.reference, managedConfigPath(managed.launcher.target, managed.reference.directory), ['--session', session.id]);
            this.adopt(session, { ...invocation, pid: null, pid_start_time: null }, managed);
        }
        return resumeStop;
    }

    /** Stop every session that may still own a worker or an unconfirmed dispatch. */
    async stopAll(
        options?: { timeoutMs?: number; processGroup?: boolean },
    ): Promise<Array<StopResult & { session: string }>> {
        this.shuttingDown = true;
        await Promise.allSettled([...this.pendingTasks.values()]);
        const results: Array<StopResult & { session: string }> = [];
        for (const session of this.registry.list()) {
            try {
                const durable = readManagedSession(this.config, session.id);
                const unconfirmed = durable && managedStartUnconfirmed(durable);
                if (!this.isRunning(session) && !unconfirmed && !(session.connected && durable)) continue;
                results.push({ session: session.id, ...(await this.stop(session, options)) });
            } catch {
                results.push({ session: session.id, ok: false, how: 'cleanup-failed', forced: false });
            }
        }
        return results;
    }

    /** Notify the process-change hook, containing its failures. */
    notify(session: Session, record: ProcessRecord): void {
        try {
            this.onProcessChange?.(session, record);
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            this.log.warn(`process-change hook failed: ${message}`);
        }
    }
}
