/** Executable Hub operations. Worker configuration makes a tool visible to a
 * model, but can never create a Hub handler or select code by name. */
import type { PlanStore } from '../state/plan.ts';
import type { ComputerService } from '../computer/service.ts';
import { directAct, directObserve } from '../computer/operations.ts';
import type { SubagentService } from '../subagents/service.ts';
import { declaredPlan, executePlan } from './plan.ts';
import { RemoteResultBuilder, type RemoteResult } from './remote-result.ts';
import { ToolFailure, type ToolContext } from './tool-context.ts';

type Handler<T> = (context: ToolContext) => T | Promise<T>;
export type ToolRoute = {
    execute: Handler<Record<string, unknown>>;
    /** Plan calls share a per-session queue, including time spent awaiting run admission. */
    queue?: 'plan';
};

/** Apply the worker's numeric boundary even to other clients. JSON.parse
 * can round large integers, including those inside opaque provider options. */
function checkNumbers(args: Record<string, unknown>): void {
    const pending: unknown[] = [args];
    while (pending.length) {
        const value = pending.pop();
        if (typeof value === 'number' && Math.abs(value) > Number.MAX_SAFE_INTEGER) {
            throw new ToolFailure('invalid_arguments', 'send integers outside the safe range as strings');
        }
        if (value !== null && typeof value === 'object') {
            for (const item of Object.values(value)) pending.push(item);
        }
    }
}

function sessionInfo({ request, caller }: ToolContext): RemoteResult {
    if (Object.keys(request.arguments).length) {
        throw new ToolFailure('invalid_arguments', 'session/info takes no arguments');
    }
    return new RemoteResultBuilder().field('session_id', caller.id)
        .field('kind', caller.kind).field('connected', caller.connected).build();
}

/** Fixed, literal dispatch table shared by old native adapters and new declarations. */
export function toolRoutes(plans: PlanStore, changed: (session: string) => void,
    family: SubagentService, computer: ComputerService): ReadonlyMap<string, ToolRoute> {
    const routes = new Map<string, ToolRoute>();
    const nativePlan: ToolRoute = {
        queue: 'plan',
        execute(context) {
            const { plan, changed: updated } = executePlan(context, plans, changed);
            return context.route === 'plan/read' ? { ...plan }
                : { revision: plan.revision, updated_at: plan.updated_at, changed: updated };
        },
    };
    routes.set('plan/read', nativePlan);
    routes.set('plan/replace', nativePlan);

    // Reserve the declared namespace for the generic result contract.
    function declare(route: string, execute: Handler<RemoteResult>, queue?: 'plan'): void {
        const key = 'declared/' + route;
        if (routes.has(key)) throw new Error('duplicate declared tool route');
        routes.set(key, {
            ...(queue ? { queue } : {}),
            execute(context) {
                checkNumbers(context.request.arguments);
                return execute(context);
            },
        });
    }
    declare('session/info', sessionInfo);
    declare('computer/observe', context => computer.execute(context, false));
    declare('computer/act', context => computer.execute(context, true));
    declare(directObserve, context => computer.execute(context, false));
    declare(directAct, context => computer.execute(context, true));
    declare('plan', context => declaredPlan(context, plans, changed), 'plan');
    for (const route of ['subagent/clean-fork', 'subagent/receive', 'subagent/send']) {
        routes.set(route, { execute: context => family.dispatch(context) });
        declare(route, context => family.declared(context));
    }
    return routes;
}
