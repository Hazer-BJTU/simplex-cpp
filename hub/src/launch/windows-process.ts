/** Local Windows process identity, launch-time job membership, and termination. */
import { execFile, spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import type { Socket } from 'node:net';
import { dirname, join, resolve as absolutePath } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { LauncherInvocation } from './invocation.ts';

const execute = promisify(execFile);
const jobSource = fileURLToPath(new URL('./windows-job.cs', import.meta.url));
const loadJob = "Add-Type -TypeDefinition ([IO.File]::ReadAllText('" + jobSource.replaceAll("'", "''") + "'))\n";
const input = "$r = [IO.StreamReader]::new([Console]::OpenStandardInput(), [Text.Encoding]::UTF8).ReadToEnd() | ConvertFrom-Json\n";
const runWorker = input + loadJob + 'exit [SimplexWorkerJob]::Run($r.job,$r.channel,$r.file,$r.arguments,$r.cwd,[string[]]$r.environment)';
// Windows PowerShell exits without running its command under DETACHED_PROCESS.
// A detached Node parent starts it hidden with working standard handles. Its
// libuv child job also reaps PowerShell if this parent fails.
const startOwner = `
const { spawn } = require('node:child_process');
const child = spawn(process.argv[1], process.argv.slice(2), { windowsHide: true, stdio: 'inherit' });
child.once('error', () => { process.exitCode = 1; });
child.once('exit', code => { process.exitCode = code ?? 1; });`;
const inspect = `
try { $p = [Diagnostics.Process]::GetProcessById([int]$env:SIMPLEX_INSPECT_PID) }
catch [ArgumentException] { 'gone'; exit 0 }
try {
    $null = $p.Handle
    if ($p.HasExited) { 'gone'; exit 0 }
    $stamp = $p.StartTime.ToFileTimeUtc().ToString([Globalization.CultureInfo]::InvariantCulture)
    if (!$env:SIMPLEX_EXPECTED_START) { $stamp; exit 0 }
    if ($stamp -ceq $env:SIMPLEX_EXPECTED_START) { $p.Kill(); 'sent' }
} finally { $p.Dispose() }`;

function powershell() {
    if (!process.env.SystemRoot) throw new Error('missing Windows system directory');
    return join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

function args(script: string) {
    return ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', "$ErrorActionPreference = 'Stop'\n" + script];
}

function quoteArgument(arg: string): string {
    if (arg && !/[\s"]/.test(arg)) return arg;
    return '"' + arg.replace(/(\\*)"/g, '$1$1\\"').replace(/\\+$/, '$&$&') + '"';
}

export interface WindowsWorker {
    owner: ChildProcess;
    pid: number;
    stamp: string;
    exited: Promise<number>;
}

/** The private status pipe carries only the actual worker identity and exit code.
 * The independently running owner keeps stdout/stderr flowing after Hub loss. */
export async function launchWindowsWorker(invocation: LauncherInvocation, job: string): Promise<WindowsWorker> {
    if ([invocation.command, ...invocation.args].some(value => value.includes('\0'))) {
        throw new TypeError('Windows worker arguments must not contain NUL');
    }
    // Keep exact values (including empty strings) and let the Windows
    // environment dictionary apply case-insensitive overrides in this order.
    const environment: string[] = [];
    for (const [key, value] of [...Object.entries(process.env), ...Object.entries(invocation.env)]) {
        if (value === undefined) continue;
        if (!key || /[=\0]/.test(key) || String(value).includes('\0')) throw new TypeError('invalid worker environment');
        environment.push(key, String(value));
    }
    // A Hub preload may itself be relative to the Hub's startup directory.
    // It is part of the worker environment, but not of the private Node bridge.
    const ownerEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== 'NODE_OPTIONS'));
    const channel = 'simplex-worker-' + randomUUID();
    const server = createServer();
    await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen('\\\\.\\pipe\\' + channel, resolve);
    });
    let owner;
    try {
        const systemShell = powershell();
        // A job may outlive the root. Its supervisors must release the worker
        // directory before the manager can retire or replace that allocation.
        owner = spawn(process.execPath, ['-e', startOwner, systemShell, ...args(runWorker)], { cwd: dirname(systemShell),
            env: ownerEnv, detached: true, windowsHide: true,
            stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (error) { server.close(); throw error; }
    const child = owner;
    return new Promise((resolve, reject) => {
        let socket: Socket | undefined;
        let diagnostic = 'Windows worker launcher exited before reporting the process identity';
        let reportExit!: (code: number) => void;
        const exited = new Promise<number>(done => { reportExit = done; });
        const cleanup = () => { if (server.listening) server.close(); socket?.destroy(); };
        const timeout = setTimeout(() => child.kill('SIGKILL'), 15000);
        const failed = (error: Error) => { clearTimeout(timeout); cleanup(); reject(error); };
        child.once('error', failed);
        child.once('close', code => {
            clearTimeout(timeout);
            const finish = () => {
                // A job kill also terminates the owner. Prefer the worker's
                // status if the final status line and owner exit arrived together.
                reportExit(code ?? 1);
                failed(new Error(diagnostic));
            };
            if (socket && !socket.closed) socket.once('close', finish);
            else finish();
        });
        server.on('connection', connection => {
            if (socket) { connection.destroy(); return; }
            socket = connection;
            server.close();
            connection.on('error', () => connection.destroy());
            const lines = createInterface({ input: connection });
            lines.on('line', line => {
                const error = /^error (\d+)$/.exec(line);
                if (error) {
                    const reason = error[1] === '2' || error[1] === '3' ? 'ENOENT' : 'Windows could not start the worker';
                    diagnostic = reason + ' (Win32 error ' + error[1] + ')';
                }
                const started = /^started ([1-9]\d*) (\d+)$/.exec(line);
                if (started?.[2]) {
                    clearTimeout(timeout);
                    resolve({ owner: child, pid: Number(started[1]), stamp: started[2], exited });
                }
                const end = /^exit (-?\d+)$/.exec(line);
                if (end) {
                    reportExit(Number(end[1]));
                    child.unref();
                    connection.unref();
                }
            });
        });
        child.stdin.on('error', () => child.kill('SIGKILL'));
        child.stdin.end(JSON.stringify({ job, channel, file: invocation.command, cwd: absolutePath(invocation.cwd),
            arguments: invocation.args.map(quoteArgument).join(' '), environment }), 'utf8');
    });
}

function options(pid: number, expected = '') {
    return { windowsHide: true, timeout: 5000, encoding: 'utf8' as const,
        env: { ...process.env, SIMPLEX_INSPECT_PID: String(pid), SIMPLEX_EXPECTED_START: expected } };
}

function stamp(output: string): string | null {
    const value = output.trim();
    return value === 'gone' || /^\d+$/.test(value) ? value : null;
}

export function windowsProcessStampSync(pid: number): string | null {
    const result = spawnSync(powershell(), args(inspect), options(pid));
    return result.status === 0 ? stamp(result.stdout) : null;
}

export async function windowsProcessStamp(pid: number): Promise<string | null> {
    try { return stamp((await execute(powershell(), args(inspect), options(pid))).stdout); }
    catch { return null; }
}

type JobStatus = 'running' | 'retained' | 'absent' | 'empty' | 'unknown';

function jobCall(pid: number, expected: string, job: string, terminate: boolean) {
    const script = loadJob + '[SimplexWorkerJob]::InspectOrStop($env:SIMPLEX_JOB,$env:SIMPLEX_INSPECT_PID,$env:SIMPLEX_EXPECTED_START,'
        + (terminate ? '$true)' : '$false)');
    const call = options(pid, expected);
    return { args: args(script), options: { ...call, timeout: 12000, env: { ...call.env, SIMPLEX_JOB: job } } };
}

function jobStatus(output: string): JobStatus {
    const result = output.trim();
    return result === 'running' || result === 'retained' || result === 'absent' || result === 'empty' ? result : 'unknown';
}

/** Startup recovery is synchronous; online admission never blocks the event loop on a Job probe. */
export function windowsJobStatusSync(pid: number, stamp: string, job: string): JobStatus {
    const call = jobCall(pid, stamp, job, false);
    const result = spawnSync(powershell(), call.args, call.options);
    return result.status === 0 ? jobStatus(result.stdout) : 'unknown';
}

export async function windowsJobStatus(pid: number, stamp: string, job: string): Promise<JobStatus> {
    const call = jobCall(pid, stamp, job, false);
    try { return jobStatus((await execute(powershell(), call.args, call.options)).stdout); }
    catch { return 'unknown'; }
}

export async function terminateWindowsProcess(pid: number, expected: string | null, job?: string): Promise<'sent' | 'absent' | 'unknown'> {
    if (!expected || !/^\d+$/.test(expected)) return 'unknown';
    try {
        if (job === undefined) return (await execute(powershell(), args(inspect), options(pid, expected))).stdout.trim() === 'sent' ? 'sent' : 'unknown';
        const call = jobCall(pid, expected, job, true);
        const result = await execute(powershell(), call.args, call.options);
        const resultCode = result.stdout.trim();
        if (resultCode === 'empty') return 'absent';
        return resultCode === 'sent' || resultCode === 'absent' ? resultCode : 'unknown';
    } catch { return 'unknown'; }
}
