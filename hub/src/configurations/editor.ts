import { spawn } from 'node:child_process';
import type { SpawnOptions } from 'node:child_process';
import { once } from 'node:events';
import { stat } from 'node:fs/promises';
import { basename, extname, join, resolve } from 'node:path';

const batchExtension = /^\.(?:cmd|bat)$/i;

async function windowsBatchPath(command: string): Promise<string> {
    const suffixes = extname(command) ? [''] : (process.env.PATHEXT ?? '.BAT;.CMD')
        .split(';').filter(suffix => batchExtension.test(suffix));
    // Bare batch launchers come from the Hub's PATH. An explicit .\name uses its cwd.
    const directories = basename(command) === command
        ? (process.env.PATH ?? '').match(/"[^"]*"|[^;"]+/g) ?? [] : ['.'];
    for (const dir of directories) {
        for (const suffix of suffixes) {
            const path = resolve(dir.replace(/^"|"$/g, ''), command + suffix);
            if (await stat(path).then(info => info.isFile(), () => false)) return path;
        }
    }
    // Starting cmd.exe would succeed even if the requested script was missing.
    throw new Error('Editor batch file not found');
}

function quoteBatchArgument(value: string): string {
    // Keep cmd metacharacters inside quotes. A doubled quote inside a quoted
    // argument reaches the native editor as one literal quote when the shim forwards %*.
    return '"' + value.replace(/(\\*)"/g, '$1$1""').replace(/\\+$/, '$&$&') + '"';
}

/** Acknowledge process creation without waiting for the user to close the editor. */
async function spawnDetached(command: string, args: string[], options: SpawnOptions = {}): Promise<void> {
    const child = spawn(command, args, { ...options, stdio: 'ignore', detached: true });
    await once(child, 'spawn');
    child.unref();
}

export async function launchEditor(command: string, args: string[]): Promise<void> {
    if (process.platform !== 'win32') return spawnDetached(command, args);
    const extension = extname(command);
    if (!batchExtension.test(extension)) {
        try { return await spawnDetached(command, args); }
        catch (error) {
            if (extension || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
    }
    const script = await windowsBatchPath(command);
    const line = [script, ...args].map(quoteBatchArgument).join(' ');
    if (/[\r\n]/.test(line) || line.length > 8191) throw new Error('Editor exceeds cmd.exe single-line limits');
    if (!process.env.SystemRoot) throw new Error('Missing Windows system directory');
    // Expand once so literal %VAR% in a filename survives. Disable delayed
    // expansion for '!' and AutoRun for this noninteractive invocation.
    await spawnDetached(join(process.env.SystemRoot, 'System32', 'cmd.exe'),
        ['/d', '/s', '/e:on', '/v:off', '/c', '"%SIMPLEX_EDITOR_COMMAND_LINE%"'], {
            windowsHide: true, windowsVerbatimArguments: true,
            env: { ...process.env, SIMPLEX_EDITOR_COMMAND_LINE: line },
        });
}
