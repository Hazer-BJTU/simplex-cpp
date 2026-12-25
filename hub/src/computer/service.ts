import type { HubConfig } from '../config.ts';
import { desktopAccess } from './access.ts';
import type { Logger } from '../log.ts';
import { ToolFailure, type ToolContext } from '../worker/tool-context.ts';
import { RemoteResultBuilder, type RemoteResult } from '../worker/remote-result.ts';
import { actionJob, isDirectDesktopRpc, observation, selectView, type Frame, type Job } from './operations.ts';
import { InputReleaseUnknown, PartialClick, robotDesktop, type Desktop } from './desktop.ts';
import { clearOrphans, ScreenshotCleanup, screenshotRoot, Screenshots, workerDirectory } from './screenshots.ts';

interface Lease {
    run: AbortSignal;
    files: Screenshots;
    current?: Frame & { direct: boolean };
}

/** One interactive desktop shared by all sessions in this Hub. */
export class ComputerService {
    private readonly config: HubConfig;
    private readonly log: Logger;
    private readonly desktop: Desktop;
    private lease: Lease | undefined;
    // Focus loss consumes the frame, but a new observation in this run must
    // not silently switch to a different window.
    private readonly windows = new WeakMap<AbortSignal, string>();
    private releaseUnknown = false;
    private pending: Promise<RemoteResult> | undefined;
    private readonly lifetime = new AbortController();
    private readonly cleanup = new ScreenshotCleanup();
    private timer?: NodeJS.Timeout;

    constructor(config: HubConfig, log: Logger, desktop = robotDesktop(config.dataDir)) {
        this.config = config;
        this.log = log;
        this.desktop = desktop;
    }

    start(): void {
        if (!this.config.computerUse.enabled) return;
        clearOrphans(screenshotRoot(this.config), this.cleanup);
        this.timer = setInterval(() => {
            this.cleanup.retry();
            if (this.pending || !this.lease) return;
            try {
                if (!this.lease.files.prune()) this.release();
            } catch {
                this.log.warn('cannot expire desktop screenshots');
                this.release();
            }
        }, 1000).unref();
    }

    async close(): Promise<void> {
        this.lifetime.abort();
        clearInterval(this.timer);
        await this.pending?.catch(() => {});
        this.release();
        this.cleanup.retry();
        if (this.cleanup.count) this.log.warn('desktop screenshots remain pending cleanup at shutdown');
    }

    private readonly release = (): void => {
        if (!this.lease || this.pending) return;
        this.lease.run.removeEventListener('abort', this.release);
        try { this.lease.files.close(); }
        catch { this.log.warn('cannot remove desktop screenshots'); }
        this.lease = undefined;
    };

    async execute(context: ToolContext, act: boolean): Promise<RemoteResult> {
        const policy = this.config.computerUse;
        if (!policy.enabled) throw new ToolFailure('computer_disabled', 'desktop access is disabled');
        const { caller, request } = context;
        const access = desktopAccess(policy, caller);
        if (!access.observe) {
            throw new ToolFailure('permission_denied', 'session has no desktop access');
        }
        if (this.releaseUnknown) {
            throw new ToolFailure('input_release_unknown', 'desktop access is suspended pending operator inspection');
        }
        // A replacement connection, run completion and operator cancellation all revoke this signal.
        const run = caller.runSignal();
        const signal = AbortSignal.any([run, context.signal, this.lifetime.signal]);
        const direct = isDirectDesktopRpc(context.route);
        const validate = () => {
            context.validate();
            if (signal.aborted) throw new ToolFailure('aborted', 'desktop access revoked');
            const caps = caller.workerCapabilities;
            if (direct && (caps?.workerId !== request.worker_id || !caps.names.includes('direct-tool-images'))) {
                throw new ToolFailure('upgrade_worker_for_direct_screenshots',
                    'Upgrade the worker for direct screenshots or use computer-use.yaml for reference mode.');
            }
        };
        validate();
        if (this.pending || (this.lease && this.lease.run !== run)) {
            throw new ToolFailure('desktop_busy', 'another operation or run owns the desktop');
        }
        // The worker fills in "normalized" before confirmation for the bundled tools.
        // Older snapshots omit the field and use PNG pixels.
        const { coordinate_space: coordinateSpace = 'pixels', view_id: viewId, ...args } = request.arguments;
        if (coordinateSpace !== 'pixels' && coordinateSpace !== 'normalized') {
            throw new ToolFailure('invalid_arguments', 'unknown coordinate space');
        }
        const job: Job = { maxEdge: policy.screenshots.maxEdge };
        const bound = this.windows.get(run);
        if (bound) job.window = bound;
        const frame = this.lease?.current;
        const requireFrame = () => {
            if (!frame || frame.id !== args.frame_id || frame.expires <= Date.now()) {
                throw new ToolFailure('stale_frame', 'observe the desktop again before acting');
            }
            if (frame.coordinateSpace !== coordinateSpace) {
                throw new ToolFailure('invalid_arguments', 'use the coordinate space of the referenced frame');
            }
            if (frame.direct !== direct) {
                throw new ToolFailure('invalid_arguments', 'use the delivery mode of the referenced frame');
            }
            return selectView(frame, viewId);
        };
        if (act) {
            const action = actionJob(args, requireFrame());
            Object.assign(job, action);
            const keyboard = action.input.action === 'key' || action.input.action === 'type';
            if (!(keyboard ? access.keyboard : access.mouse)) {
                throw new ToolFailure('permission_denied', 'desktop input is disabled for this device');
            }
        } else if (Object.hasOwn(args, 'bind_window')) {
            if (viewId !== undefined || Object.keys(args).length !== 1 || typeof args.bind_window !== 'boolean') {
                throw new ToolFailure('invalid_arguments', 'bind_window requires a full observation');
            }
            if (args.bind_window) job.window = bound ?? true;
            else delete job.window;
        } else if (viewId !== undefined || Object.keys(args).length) {
            Object.assign(job, observation(args, requireFrame()));
        }
        if (!this.lease) {
            this.lease = { run, files: new Screenshots(this.config, caller.id,
                workerDirectory(this.config, caller.id), this.cleanup) };
            run.addEventListener('abort', this.release, { once: true });
        }
        const lease = this.lease;
        // Consume before dispatch, even when the helper dies or the reply is lost.
        delete lease.current;
        this.pending = this.perform(job, coordinateSpace, direct, lease, signal, validate, requireFrame);
        try { return await this.pending; }
        finally {
            this.pending = undefined;
            if (run.aborted || this.lifetime.signal.aborted || !lease.current) this.release();
        }
    }

    private async perform(job: Job, coordinateSpace: Frame['coordinateSpace'], direct: boolean, lease: Lease,
        signal: AbortSignal, validate: () => void, requireFrame: () => Frame): Promise<RemoteResult> {
        let dispatched = false;
        const operation = job.input?.action ?? 'observe';
        const result = new RemoteResultBuilder().field('operation', operation);
        try {
            const shot = await this.desktop(job, signal, () => {
                validate();
                if (job.layout) requireFrame();
            }, () => { dispatched = true; });
            validate();
            if (job.window && (!shot.window || (job.window !== true && shot.window !== job.window))) {
                throw new ToolFailure('focus_lost', 'could not verify the target window');
            }
            const views = shot.views ?? [];
            if (views.length !== (job.regions?.length ?? 0)) throw new Error('incomplete desktop capture');
            const pngs = [shot.png, ...views.map(view => view.png)];
            const { id, paths } = await lease.files.publish(pngs, validate);
            validate();
            if (shot.window) this.windows.set(lease.run, shot.window);
            else this.windows.delete(lease.run);
            const policy = this.config.computerUse;
            const { bounds, layout, width, height, sampledAt } = shot;
            const expires = sampledAt + 1000 * policy.frameTtlSeconds;
            // Encoding, IPC and writing the file all count against input
            // freshness. Retain an old image for comparison only.
            const expired = !Number.isFinite(expires) || Date.now() >= expires;
            lease.current = { id, coordinateSpace, direct, bounds, layout, width, height, expires: expired ? 0 : expires,
                views: views.map(({ bounds, width, height }) => ({ bounds, width, height })) };
            const units = coordinateSpace === 'normalized'
                ? 'as normalized integers from (0,0) at top left to (1000,1000) at bottom right'
                : 'in PNG pixels from the top left';
            const fields: Record<string, string | number | boolean> = {
                input_dispatched: dispatched, frame_id: id, path: paths[0]!, width, height,
                coordinate_space: coordinateSpace, frame_expired: expired,
                ...(shot.window ? { window_bound: true } : {}),
                ...(shot.waitStatus ? { wait_status: shot.waitStatus } : {}) };
            for (const [i, view] of views.entries()) {
                const name = 'view_' + (i + 1);
                fields[name + '_path'] = paths[i + 1]!;
                fields[name + '_width'] = view.width;
                fields[name + '_height'] = view.height;
            }
            const viewHint = views.length ? ' View 0 is the full screen. Views 1 through ' + views.length
                + ' are the requested regions in order. Use view_id for coordinates within that image.'
                + ' All views share one frame_id. A new capture replaces them all.' : '';
            const waitHint = shot.waitStatus && shot.waitStatus !== 'stable'
                ? ' No settled change confirmed. Observe again if needed. Never repeat input automatically.' : '';
            const stale = 'This image is for comparison only. Observe again before acting or cropping.';
            const guidance = (expired ? stale : 'Use only this frame_id. Use target centers ' + units
                + '. Verify the effect before acting again.') + viewHint + waitHint;
            if (direct) {
                const hint = (views.length ? 'Inspect the attached images directly. The temporary cached PNG paths are above. '
                    : 'Inspect the attached screenshot directly. The temporary cached PNG is at the path above. ') + guidance;
                const metadata = Object.entries({ operation, ...fields }).map(([key, value]) =>
                    `[[${key}]]: ${value}`).join('\n');
                return { content: {
                    type: 'text', modality: 'text', raw: metadata + '\n\n' + hint,
                    extras: { 'simplex.additional_content': pngs.map(png => ({
                        type: 'external_ref', modality: 'image', raw: 'data:image/png;base64,' + png.toString('base64'),
                    })) },
                } };
            }
            for (const [key, value] of Object.entries(fields)) result.field(key, value);
            const inspect = views.length ? 'Use modality_assist with the desired paths in one array. '
                : 'Use modality_assist with path as a one-element array. ';
            return result.block('hint', (expired ? '' : inspect) + guidance).build();
        } catch (error) {
            if (error instanceof InputReleaseUnknown) {
                this.releaseUnknown = true;
                this.log.error('Desktop access suspended. Check for held keys or buttons before restarting the Hub.');
                throw error;
            }
            if (error instanceof PartialClick) {
                const effect = error.clicks === 1 ? 'Only the first click was sent.' : 'The pointer moved. No click was sent.';
                const focus = error.code === 'focus_lost' ? ' Restore focus to the target window.' : '';
                return result.field('pointer_move_dispatched', true).field('click_dispatched', error.clicks === 1)
                    .field('clicks_dispatched', error.clicks).field('partial_delivery', true)
                    .field('screenshot_available', false).field('reason', error.code)
                    .block('hint', effect + focus + ' Observe again before acting. Do not repeat input automatically.').build();
            }
            if (dispatched) {
                if (error instanceof ToolFailure && error.code === 'focus_lost') {
                    return result.field('input_dispatched', true).field('screenshot_available', false)
                        .field('reason', 'focus_lost').block('hint',
                            'Input was dispatched. Restore focus and observe again. Do not repeat input automatically.').build();
                }
                return result.field('input_dispatched', true).field('screenshot_available', false)
                    .block('hint', 'Input was dispatched but capture failed. Observe again before any further action.').build();
            }
            if (error instanceof ToolFailure) throw error;
            throw new ToolFailure('screenshot_unavailable', 'failed to capture or save a screenshot');
        }
    }
}
