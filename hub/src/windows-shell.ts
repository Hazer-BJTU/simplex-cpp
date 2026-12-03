import { join } from 'node:path';

/** Use the system Windows PowerShell independently of the caller's PATH. */
export function windowsPowerShell(): string {
    if (!process.env.SystemRoot) throw new Error('missing Windows system directory');
    return join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}
