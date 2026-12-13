/** Keep native failures and synchronous pixel conversion out of the Hub. */
import { fork } from 'node:child_process';
import { join } from 'node:path';
import { ToolFailure } from '../worker/tool-context.ts';
import type { Capture, Job } from './operations.ts';

export type Desktop = (job: Job, signal: AbortSignal, validate: () => void,
    dispatched: () => void) => Promise<Capture>;

const failures: Record<string, string> = {
    delivery_unknown: 'input may have been delivered; observe again before acting',
    stale_frame: 'display layout changed; observe again before acting',
    permission_denied: 'desktop permission is missing on the Hub host',
    backend_unavailable: 'install the optional RobotJS and PNG modules in the Hub data directory',
    unsupported_environment: 'the Hub needs an interactive Windows, macOS or X11 desktop',
    capture_failed: 'the desktop helper could not capture a screenshot',
};

export function robotDesktop(dataDir: string): Desktop {
    const helper = new URL(import.meta.url.endsWith('.ts') ? './helper.ts' : './helper.js', import.meta.url);
    const dependencies = join(dataDir, 'computer-use', 'node_modules');
    return (job, signal, validate, dispatched) => new Promise<Capture>((resolve, reject) => {
        const child = fork(helper, [dependencies], {
            execArgv: [], serialization: 'advanced', stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        });
        let sent = false;
        let result: Capture | undefined;
        let failure: unknown;
        const abort = () => child.kill('SIGKILL');
        const deadline = setTimeout(abort, 15000);
        signal.addEventListener('abort', abort, { once: true });
        child.once('error', abort);
        child.on('message', (reply: { ready?: boolean; dispatched?: boolean; error?: string; result?: Capture }) => {
            if (reply.ready && !sent) {
                try {
                    // Loading the native backend may have outlived the connection or frame.
                    validate();
                    sent = true;
                    child.send(job, error => { if (error) abort(); });
                } catch (error) {
                    failure = error;
                    abort();
                }
            } else if (reply.dispatched) {
                dispatched();
            } else if (reply.error) {
                failure = new ToolFailure(reply.error, failures[reply.error] ?? 'desktop is unavailable');
            } else {
                result = reply.result;
            }
        });
        // Hold the desktop until even a timed-out native process has exited.
        child.once('close', () => {
            clearTimeout(deadline);
            signal.removeEventListener('abort', abort);
            if (failure) reject(failure);
            else if (result) resolve(result);
            else if (sent && job.input) reject(new ToolFailure('delivery_unknown',
                'input may have been delivered; observe again before acting'));
            else reject(new ToolFailure('desktop_unavailable', 'desktop helper failed or timed out'));
        });
    });
}
