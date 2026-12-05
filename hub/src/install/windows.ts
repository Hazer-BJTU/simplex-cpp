import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join, toNamespacedPath } from 'node:path';
import { promisify } from 'node:util';
import { windowsPowerShell } from '../windows-shell.ts';

const execute = promisify(execFile);
const source = fileURLToPath(new URL('./windows-installer.cs', import.meta.url));
type Operation = 'Prepare' | 'Lock' | 'SyncDirectory' | 'Probe' | 'UpdatePath';

function invocation(operation: Operation, path: string, legacyWorkspace?: string) {
    const parameters = operation === 'Lock' ? '$env:SIMPLEX_INSTALL_PATH, $env:SIMPLEX_LEGACY_WORKSPACE' : '$env:SIMPLEX_INSTALL_PATH';
    const script = "$ErrorActionPreference = 'Stop'\n$ProgressPreference = 'SilentlyContinue'\n"
        + '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)\n'
        + 'try { Add-Type -TypeDefinition ([IO.File]::ReadAllText($env:SIMPLEX_INSTALL_HELPER))\n'
        + `[SimplexWorkerInstaller]::${operation}(${parameters}) }\n`
        + 'catch { [Console]::Error.WriteLine($_.Exception.GetBaseException().Message); exit 1 }';
    const args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-OutputFormat', 'Text',
        '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')];
    const nativePath = operation === 'Prepare' || operation === 'Lock' || operation === 'SyncDirectory'
        ? toNamespacedPath(path) : path;
    return { args, env: { ...process.env, SIMPLEX_INSTALL_HELPER: source, SIMPLEX_INSTALL_PATH: nativePath,
        SIMPLEX_LEGACY_WORKSPACE: legacyWorkspace ? toNamespacedPath(legacyWorkspace) : '' } };
}

export function windowsLock(path: string, legacyWorkspace?: string) {
    const { args, env } = invocation('Lock', path, legacyWorkspace);
    return spawn(windowsPowerShell(), args, { env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
}

export async function windowsInstall(operation: Exclude<Operation, 'Lock'>, path: string): Promise<void> {
    const { args, env } = invocation(operation, path);
    try { await execute(windowsPowerShell(), args, { env, windowsHide: true, timeout: 45000, maxBuffer: 256 * 1024 }); }
    catch (error) {
        const failure = error as Error & { stderr?: string; code?: string | number };
        throw new Error(`${operation} failed for ${path}: ${failure.stderr?.trim() || failure.code || failure.message}`);
    }
}

export function windowsPathComponent(name: string): boolean {
    return !!name && !/[<>:"/\\|?*\x00-\x1f\x7f]|[. ]$/.test(name)
        && !/^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[1-9¹²³]) *(?:\.|$)/i.test(name);
}

export function windowsDestination(input: string): string {
    let path = input.replaceAll('/', '\\');
    if (/^\\\\\?\\UNC\\/i.test(path)) path = '\\\\' + path.slice(8);
    else if (/^\\\\\?\\[a-z]:\\/i.test(path)) path = path.slice(4);
    if (/^(?:[a-z]:(?!\\)|\\(?!\\)|\\\\[?.]\\)/i.test(path))
        throw new Error('Installation directory needs a fully qualified drive, a UNC share, or a relative path');
    const parts = path.replace(/^[a-z]:\\|^\\\\/i, '').split('\\').filter(Boolean);
    if (path.startsWith('\\\\') && parts.length < 3)
        throw new Error('Installation requires a directory below a fully qualified UNC share');
    if (parts.some(part => part !== '.' && part !== '..' && !windowsPathComponent(part)))
        throw new Error('Invalid Windows installation directory component');
    return path;
}

export function powershellQuote(value: string): string {
    return "'" + value.replace(/['\u2018-\u201b]/g, quote => "'" + quote) + "'";
}

export function windowsPathCommand(directory: string): string {
    const bin = join(directory, 'bin');
    if (bin.includes(';')) throw new Error('A semicolon in this directory cannot be represented in PATH');
    return '$env:Path = ' + powershellQuote(bin + ';') + ' + $env:Path';
}
