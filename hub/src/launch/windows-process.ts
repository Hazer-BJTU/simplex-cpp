/** Windows process incarnation checks for the local Hub supervisor. */
import { execFile, spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const probeTimeoutMs = 5000;

// Keep the process handle open from the creation-time check through termination.
// Windows cannot recycle its PID while that handle exists. All inputs are
// passed as data; neither the worker command nor its arguments enter the script.
const inspectOrStop = `
$ErrorActionPreference = 'Stop'
try { $p = [Diagnostics.Process]::GetProcessById([int]$env:SIMPLEX_INSPECT_PID) }
catch [ArgumentException] { 'gone'; exit 0 }
try {
    $null = $p.Handle
    if ($p.HasExited) { 'gone'; exit 0 }
    $start = $p.StartTime.ToFileTimeUtc().ToString([Globalization.CultureInfo]::InvariantCulture)
    if (!$env:SIMPLEX_EXPECTED_START) { $start; exit 0 }
    if ($env:SIMPLEX_EXPECTED_START -cne $start) { 'gone'; exit 0 }
    $remaining = [long]$env:SIMPLEX_STOP_DEADLINE - [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    if ($remaining -le 0) { exit 1 }
    if ($env:SIMPLEX_STOP_TREE -eq '1') {
        $info = [Diagnostics.ProcessStartInfo]::new()
        $info.FileName = [IO.Path]::Combine([Environment]::SystemDirectory, 'taskkill.exe')
        $info.Arguments = '/PID ' + $p.Id + ' /T /F'
        $info.UseShellExecute = $false
        $info.CreateNoWindow = $true
        $info.RedirectStandardOutput = $info.RedirectStandardError = $true
        $killer = [Diagnostics.Process]::Start($info)
        try {
            $killer.BeginOutputReadLine()
            $killer.BeginErrorReadLine()
            if (!$killer.WaitForExit([int][Math]::Min([long]${probeTimeoutMs}, $remaining))) { exit 1 }
            if ($killer.ExitCode -ne 0) { exit 1 }
        } finally {
            try { if (!$killer.HasExited) { $killer.Kill(); $killer.WaitForExit() } }
            finally { $killer.Dispose() }
        }
    } else { $p.Kill() }
    'sent'
} finally { $p.Dispose() }
`;

function invocation(pid: number, expected = '', tree = false) {
    const root = process.env.SystemRoot;
    if (!root || !Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff) return null;
    return {
        file: join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
        args: ['-NoProfile', '-NonInteractive', '-Command', inspectOrStop],
        options: { windowsHide: true, timeout: probeTimeoutMs, encoding: 'utf8' as const,
            env: { ...process.env, SIMPLEX_INSPECT_PID: String(pid),
                SIMPLEX_EXPECTED_START: expected, SIMPLEX_STOP_TREE: tree ? '1' : '0',
                SIMPLEX_STOP_DEADLINE: String(Date.now() + probeTimeoutMs) } },
    };
}

/** A FILETIME stamp, confirmed absence, or null for an inconclusive probe. */
export function windowsProcessStampSync(pid: number): string | null {
    const call = invocation(pid);
    if (!call) return null;
    const result = spawnSync(call.file, call.args, call.options);
    return result.status === 0 ? stamp(result.stdout) : null;
}

function stamp(output: string): string | null {
    const value = output.trim();
    return value === 'gone' || /^\d+$/.test(value) ? value : null;
}

export async function windowsProcessStamp(pid: number): Promise<string | null> {
    const call = invocation(pid);
    if (!call) return null;
    try { return stamp((await execute(call.file, call.args, call.options)).stdout); }
    catch { return null; }
}

export async function terminateWindowsProcess(pid: number, expected: string | null, tree: boolean): Promise<boolean> {
    if (!expected || !/^\d+$/.test(expected)) return false;
    const call = invocation(pid, expected, tree);
    if (!call) return false;
    // Bound the Hub's wait. Let the helper reap taskkill before releasing the
    // pinned root handle even if the caller's deadline expires first.
    const helper = execute(call.file, call.args, { ...call.options, timeout: 0 });
    const operation = helper.then(result => result.stdout.trim() === 'sent', () => false);
    let timer: NodeJS.Timeout | undefined;
    try {
        return await Promise.race([operation, new Promise<boolean>(resolve => {
            timer = setTimeout(() => {
                helper.child.unref();
                helper.child.stdout?.destroy();
                helper.child.stderr?.destroy();
                resolve(false);
            }, probeTimeoutMs);
            timer.unref();
        })]);
    } finally { clearTimeout(timer); }
}
