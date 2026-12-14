/** Desktop authority belongs to the Hub session, never to a worker-supplied spec. */
import type { ComputerUseGrant, ComputerUsePolicy } from '../../ui/protocol.ts';
import type { HubConfig } from '../config.ts';
import type { Session } from '../state/registry.ts';
import { configError } from '../configurations/store.ts';

type Policy = HubConfig['computerUse'];
const disabled: ComputerUseGrant = { observe: false, mouse: false, keyboard: false };

export function panelPolicy(policy: Policy): ComputerUsePolicy {
    return { authorization: policy.authorization, mouse: policy.permissions.mouse, keyboard: policy.permissions.keyboard };
}

function validGrant(value: unknown): value is ComputerUseGrant {
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 3) return false;
    const fields = value as Record<string, unknown>;
    return typeof fields.observe === 'boolean' && typeof fields.mouse === 'boolean'
        && typeof fields.keyboard === 'boolean' && (fields.observe || (!fields.mouse && !fields.keyboard));
}

/** Treat invalid or legacy state as ungranted. Never derive a grant from SessionSpec. */
export function restoredGrant(value: unknown): ComputerUseGrant | undefined {
    return validGrant(value) && value.observe ? value : undefined;
}

export function requestedGrant(policy: Policy, value: unknown): ComputerUseGrant | undefined {
    if (!policy.enabled || policy.authorization !== 'session') {
        throw configError('Session desktop grants are disabled on this Hub', 403);
    }
    if (!validGrant(value)) throw configError('Specify observe, mouse and keyboard as booleans. Input requires observation.');
    if ((value.mouse && !policy.permissions.mouse) || (value.keyboard && !policy.permissions.keyboard)) {
        throw configError('This Hub does not allow the requested input device');
    }
    return value.observe ? value : undefined;
}

/** Re-evaluate the host ceiling on every request, including after a Hub restart. */
export function desktopAccess(policy: Policy, session: Session): ComputerUseGrant {
    if (!policy.enabled || session.kind !== 'ordinary') return disabled;
    if (policy.authorization === 'allowlist') {
        return policy.allowedSessions.includes(session.id) ? { observe: true, ...policy.permissions } : disabled;
    }
    const grant = session.computerUse;
    if (!grant?.observe) return disabled;
    return { observe: true, mouse: policy.permissions.mouse && grant.mouse,
        keyboard: policy.permissions.keyboard && grant.keyboard };
}
