/** The same authorization, validation, storage and publication for both contracts. */
import { ToolFailure, type ToolContext } from './tool-context.ts';
import { RemoteResultBuilder, type RemoteResult } from './remote-result.ts';
import { validMarkdown, type PlanStore } from '../state/plan.ts';

export function executePlan(context: ToolContext, plans: PlanStore, changed: (session: string) => void) {
    const { route, request, caller } = context;
    const args = request.arguments;
    const reading = args.operation === 'read';
    if (Object.keys(args).some(key => key !== 'operation' && key !== 'markdown')
        || (!reading && args.operation !== 'replace')
        || (route !== 'declared/plan' && route !== (reading ? 'plan/read' : 'plan/replace'))
        || (reading ? Object.hasOwn(args, 'markdown') : !validMarkdown(args.markdown))) {
        throw new ToolFailure('invalid_arguments', 'invalid plan operation or markdown (maximum 64 KiB)');
    }
    // No await between the authorization check, disk commit and publication.
    context.validate();
    try {
        const result = reading ? { plan: plans.read(caller.id), changed: false }
            : plans.replace(caller.id, args.markdown as string);
        if (result.changed) {
            try { changed(caller.id); } catch { /* recoverable by resubscription */ }
        }
        return result;
    } catch {
        throw new ToolFailure('storage_error', 'plan storage failed; previous plan was preserved');
    }
}

export function declaredPlan(context: ToolContext, plans: PlanStore, changed: (session: string) => void): RemoteResult {
    const result = executePlan(context, plans, changed);
    const out = new RemoteResultBuilder().field('revision', result.plan.revision);
    if (context.request.arguments.operation === 'read') out.block('plan', result.plan.markdown);
    else out.field('status', result.changed ? 'plan updated' : 'plan unchanged');
    return out.build();
}
