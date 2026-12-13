/** Only model-visible data crosses the declared subagent boundary.
 * Native exports own their private cursors and worker-local destinations. */
import { ToolFailure } from '../worker/tool-context.ts';
import { RemoteResultBuilder, type RemoteResult } from '../worker/remote-result.ts';
import { clip } from './receive-preview.ts';

type Data = Record<string, unknown>;

/** The public message argument is text. The child payload retains the native part contract. */
export function sendArguments(args: Data): Data {
    if (typeof args.operation !== 'string' || Object.hasOwn(args, 'content')) {
        throw new ToolFailure('invalid_arguments', 'expected a subagent operation and optional request text');
    }
    if (args.operation !== 'message') return args;
    const { request, ...rest } = args;
    if (typeof request !== 'string' || !request) {
        throw new ToolFailure('invalid_arguments', 'message requires nonempty request text');
    }
    return { ...rest, content: [{ type: 'text', modality: 'text', raw: request }] };
}

function fields(out: RemoteResultBuilder, value: Data, names: string[]): void {
    for (const key of names) {
        const item = value[key];
        if (typeof item === 'string') out.field(key, clip(item, key === 'error' ? 1024 : 256));
        else if (typeof item === 'boolean' || typeof item === 'number') out.field(key, item);
    }
}

export function receiptResult(value: Data): RemoteResult {
    const out = new RemoteResultBuilder();
    fields(out, value, ['subagent_id', 'lifecycle', 'operation', 'operation_id', 'request_id', 'state', 'replayed']);
    if (value.operation === 'stop') out.field('hint', 'Shutdown requested. Confirmed cleanup removes persistence.');
    else if (value.operation) out.field('hint', value.state === 'rejected'
        ? 'Payload was not enqueued. Inspect child status before another attempt.'
        : 'Dispatch is not task completion. Check the request outcome before repeating.');
    else out.field('hint', 'Receive until ready and connected before sending a task.');
    return out.build();
}

export function previewResult(value: Data): RemoteResult {
    const out = new RemoteResultBuilder();
    const status = ['subagent_id', 'lifecycle', 'health', 'connected', 'pending_approvals', 'active', 'error'];
    if (Array.isArray(value.subagents)) {
        out.field('subagents', value.subagents.length);
        for (const child of value.subagents.slice(0, 32)) fields(out.separate(), child, status);
        if (value.subagents.length > 32) out.field('omitted_children', value.subagents.length - 32);
    } else {
        fields(out, value, status);
        const preview = value.preview as Data;
        if (typeof preview.response !== 'string') throw new Error('missing subagent preview');
        const text = clip(preview.response, 16 * 1024);
        const truncated = preview.truncated === true || text !== preview.response;
        out.field('truncated', truncated);
        fields(out, preview, ['stale', 'incomplete', 'history_truncated']);
        if (typeof preview.request_id === 'string') out.field('response_request_id', clip(preview.request_id, 128));
        if (value.latest_request) fields(out, value.latest_request as Data, ['request_id', 'operation', 'state', 'status']);
        out.block('response', text, truncated);
    }
    return out.build();
}
