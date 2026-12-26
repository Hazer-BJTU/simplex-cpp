/** Keep native failures and synchronous pixel conversion out of the Hub. */
import { fork } from 'node:child_process';
import { join } from 'node:path';
import { ToolFailure } from '../worker/tool-context.ts';
import type { Capture, Job } from './operations.ts';

export type Desktop = (job: Job, signal: AbortSignal, validate: () => void,
    dispatched: () => void) => Promise<Capture>;

/** The worker gets the existing non-retryable error. The Hub must also fence future runs. */
export class InputReleaseUnknown extends ToolFailure {
    constructor() {
        super('delivery_unknown', 'native input release could not be confirmed');
    }
}

/** A native release was confirmed and the next click was never sent. */
export class PartialClick extends ToolFailure {
    readonly clicks: 0 | 1;
    constructor(reason: 'focus_lost' | 'stale_frame' | 'aborted', clicks: 0 | 1) {
        super(reason, 'pointer moved but the click sequence stopped');
        this.clicks = clicks;
    }
}

const RELEASE_GRACE_MS = 2000;

const failures: Record<string, string> = {
    delivery_unknown: 'input may have been delivered; observe again before acting',
    stale_frame: 'frame expired or display layout changed. Observe again before acting',
    permission_denied: 'desktop permission is missing on the Hub host',
    backend_unavailable: 'install the optional RobotJS and PNG modules in the Hub data directory',
    unsupported_environment: 'the Hub needs an interactive Windows, macOS or X11 desktop',
    capture_failed: 'the desktop helper could not capture a screenshot',
    window_binding_unavailable: 'window binding needs Windows and the optional koffi module',
    focus_lost: 'target window is no longer focused or the pointer target is outside it',
};

function helperEnvironment(): NodeJS.ProcessEnv {
    if (process.platform !== 'win32') return process.env;
    // Without DPI awareness, Windows can report scaled display bounds while
    // RobotJS captures physical pixels. Set the layer before Node starts so
    // capture and pointer input use the same coordinates in every helper.
    const env = { ...process.env };
    const key = Object.keys(env).find(name => name.toUpperCase() === '__COMPAT_LAYER') ?? '__COMPAT_LAYER';
    const layers = (env[key] ?? '').split(/\s+/)
        .filter(layer => layer && !/^(DPIUNAWARE|GDIDPISCALING|HIGHDPIAWARE)$/i.test(layer));
    env[key] = [...layers, 'HIGHDPIAWARE'].join(' ');
    return env;
}

export function robotDesktop(dataDir: string): Desktop {
    const helper = new URL(import.meta.url.endsWith('.ts') ? './helper.ts' : './helper.js', import.meta.url);
    const dependencies = join(dataDir, 'computer-use', 'node_modules');
    return (job, signal, validate, dispatched) => new Promise<Capture>((resolve, reject) => {
        const child = fork(helper, [dependencies], {
            env: helperEnvironment(),
            execArgv: [], serialization: 'advanced', stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        });
        let sent = false;
        let admittedInput = false;
        let inInput = false;
        let stopping = false;
        let settled = false;
        let terminated = false;
        let grace: NodeJS.Timeout | undefined;
        let result: Capture | undefined;
        let failure: unknown;
        const terminate = () => {
            if (terminated) return;
            terminated = true;
            child.kill('SIGKILL');
        };
        // Give an admitted native press time to release. A hung call must
        // neither keep the Hub alive forever nor free the desktop for reuse.
        const abort = () => {
            if (settled) return;
            stopping = true;
            grace ??= setTimeout(() => {
                if (settled) return;
                finish();
                terminate();
                child.channel?.unref();
                child.unref();
            }, RELEASE_GRACE_MS);
            if (!inInput) terminate();
        };
        const deadline = setTimeout(abort, 15000);
        signal.addEventListener('abort', abort, { once: true });
        child.on('error', abort);
        child.on('message', (reply: { ready?: boolean; inputReady?: boolean; dispatched?: boolean; clicksDispatched?: 0 | 1;
            error?: string; result?: Capture }) => {
            if (settled) return;
            // The next grant request, final receipt or failure is sent only
            // after the previous native call returned, including its release.
            inInput = false;
            if (reply.error === 'input_release_unknown') failure = new InputReleaseUnknown();
            if (reply.dispatched) dispatched();
            const clicks = reply.clicksDispatched;
            if (stopping) {
                if (clicks !== undefined && !failure) failure = new PartialClick('aborted', clicks);
                return abort();
            }
            if ((reply.ready && !sent) || (reply.inputReady && sent && job.input)) {
                try {
                    validate();
                    if (reply.inputReady) {
                        inInput = admittedInput = true;
                        child.send('input', error => { if (error) abort(); });
                    } else {
                        sent = true;
                        child.send(job, error => { if (error) abort(); });
                    }
                } catch (error) {
                    inInput = false;
                    if (clicks !== undefined) {
                        failure = new PartialClick(error instanceof ToolFailure && error.code === 'stale_frame'
                            ? 'stale_frame' : 'aborted', clicks);
                    } else if (!admittedInput) failure = error;
                    abort();
                }
            } else if (reply.error && !failure) {
                failure = clicks !== undefined && (reply.error === 'focus_lost' || reply.error === 'stale_frame')
                    ? new PartialClick(reply.error, clicks)
                    : new ToolFailure(reply.error, failures[reply.error] ?? 'desktop is unavailable');
            } else {
                result = reply.result;
            }
        });
        function finish(): void {
            if (settled) return;
            settled = true;
            clearTimeout(deadline);
            clearTimeout(grace);
            signal.removeEventListener('abort', abort);
            if (inInput) reject(new InputReleaseUnknown());
            else if (failure) reject(failure);
            else if (result) resolve(result);
            else if (admittedInput) reject(new ToolFailure('delivery_unknown',
                'input may have been delivered; observe again before acting'));
            else reject(new ToolFailure('desktop_unavailable', 'desktop helper failed or timed out'));
        }
        child.once('close', finish);
    });
}
