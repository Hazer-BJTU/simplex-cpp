import { useEffect, useState } from 'react';
import type {
    ComputerUseCheck, ComputerUseGrant, ComputerUsePolicy, ComputerUseStatus,
    ConfigSelection, RestOperations, SessionResponse,
} from '../../../ui/index.ts';
import { Button } from '../ui/Button.tsx';
import { Glyph } from '../ui/icons.tsx';
import { Dialog, DialogContent } from '../ui/overlays.tsx';
import { useClient } from './ClientContext.tsx';

export const desktopOff: ComputerUseGrant = { observe: false, mouse: false, keyboard: false };

export function accessLabel(access: ComputerUseGrant): string {
    if (!access.observe) return 'Off';
    if (access.mouse && access.keyboard) return 'Mouse & keyboard';
    if (access.mouse) return 'Mouse';
    if (access.keyboard) return 'Keyboard';
    return 'View only';
}

/** A late response for a previous picker selection cannot enable the current selection. */
export function useComputerCheck(selection: ConfigSelection | string | null): ComputerUseCheck | undefined {
    const { rest } = useClient();
    const session = typeof selection === 'string' ? selection : undefined;
    const launchConfig = typeof selection === 'object' ? selection?.launchConfig : undefined;
    const workerConfig = typeof selection === 'object' ? selection?.workerConfig : undefined;
    const key = session ?? (launchConfig && workerConfig ? launchConfig + '/' + workerConfig : null);
    const [result, setResult] = useState<{ key: string; check: ComputerUseCheck }>();
    useEffect(() => {
        if (!key) { setResult(undefined); return; }
        let current = true;
        const body = session ? { session } : { launchConfig, workerConfig };
        void rest.request<ComputerUseCheck>('POST', '/api/configurations/computer-use', { body })
            .then(check => { if (current) setResult({ key, check }); })
            .catch(() => {
                if (current) setResult({ key, check: { observationBlocked: 'Could not check desktop tools. Review the selected configurations.' } });
            });
        return () => { current = false; };
    }, [key, session, launchConfig, workerConfig, rest]);
    return key === result?.key ? result?.check : undefined;
}

function Option({ label, checked, disabled, change }: {
    label: string; checked: boolean; disabled: boolean; change: (checked: boolean) => void;
}) {
    return (
        <label className={`flex min-h-9 items-center gap-2 text-sm ${disabled ? 'text-ink-faint' : 'cursor-pointer text-ink'}`}>
            <input type="checkbox" checked={checked} disabled={disabled} onChange={event => change(event.target.checked)}
                className="size-4 shrink-0 cursor-pointer rounded accent-accent focus-visible:outline-interactive disabled:cursor-not-allowed" />
            {label}
        </label>
    );
}

function screenshotNotice(mode: ComputerUseCheck['deliveryMode']): string {
    if (mode === 'reference') {
        return 'A vision provider may receive desktop screenshots and send a description to the main model.';
    }
    // Revocation remains available while the saved configuration is loading or unreadable.
    const recipient = mode === 'direct'
        ? 'The main model receives desktop screenshots.'
        : 'A model provider may receive desktop screenshots.';
    return recipient + ' Revoking access stops new screenshots and input. Later requests may still include saved images.';
}

export function ComputerUseOptions({ value, onChange, policy, check, disabled, readOnly = false, initialAccess }: {
    value: ComputerUseGrant; onChange: (value: ComputerUseGrant) => void;
    policy: ComputerUsePolicy; check: ComputerUseCheck | undefined; disabled: boolean; readOnly?: boolean;
    initialAccess?: ComputerUseGrant;
}) {
    const devices = (['mouse', 'keyboard'] as const).filter(name => !policy[name]);
    const blocked = !check || !!check.observationBlocked;
    return (
        <fieldset className="min-w-0">
            <legend className={initialAccess ? 'sr-only' : 'flex items-center gap-2 text-sm font-medium text-ink'}>
                <Glyph name="desktop" size="sm" /> Computer Use
            </legend>
            <Option label="Allow desktop observation" checked={value.observe}
                disabled={disabled || (blocked && !value.observe)}
                change={observe => onChange({ ...desktopOff, observe })} />
            {value.observe && (
                <div className="ml-2 flex flex-wrap gap-x-3 border-l border-line pl-3 sm:gap-x-5 sm:pl-4">
                    <Option label="Mouse control" checked={value.mouse}
                        disabled={disabled || !policy.mouse || blocked || !!check?.inputBlocked}
                        change={mouse => onChange({ ...value, mouse })} />
                    <Option label="Keyboard input" checked={value.keyboard}
                        disabled={disabled || !policy.keyboard || blocked || !!check?.inputBlocked}
                        change={keyboard => onChange({ ...value, keyboard })} />
                </div>
            )}
            <div className="mt-1 space-y-1 text-xs leading-relaxed text-ink-muted" aria-live="polite">
                {!readOnly && (!check ? <p>Checking desktop tools…</p> : check.observationBlocked
                    ? <p>{check.observationBlocked}</p>
                    : <>
                        {check.warning && <p>{check.warning}</p>}
                        {value.observe && check.inputBlocked && <p>{check.inputBlocked}</p>}
                        {value.observe && devices.length > 0 && <p>The Hub disables {devices.join(' and ')} input.</p>}
                    </>)}
                {(value.observe || initialAccess?.observe) && (
                    <p className="text-warn">{screenshotNotice(check?.deliveryMode)}</p>
                )}
            </div>
        </fieldset>
    );
}

export function ComputerUseDialog({ session, status, busy, onClose }: {
    session: string; status: ComputerUseStatus; busy: boolean; onClose: () => void;
}) {
    const client = useClient();
    const [revision] = useState(status.revision);
    const [value, setValue] = useState(status.access);
    const [error, setError] = useState('');
    const [saving, setSaving] = useState(false);
    const managed = status.policy.authorization === 'allowlist';
    const stale = revision !== status.revision;
    const readOnly = managed || busy || stale;
    const check = useComputerCheck(session);
    const unchanged = value.observe === status.access.observe && value.mouse === status.access.mouse
        && value.keyboard === status.access.keyboard;
    const blocked = value.observe && (!check || check.observationBlocked || (check.inputBlocked && (value.mouse || value.keyboard)));
    async function save() {
        if (readOnly || !revision || saving || blocked) return;
        setSaving(true);
        try {
            const body = { revision, computerUse: value } satisfies RestOperations['PUT /api/sessions/:id/computer-use']['body'];
            await client.rest.request<SessionResponse>('PUT', `/api/sessions/${encodeURIComponent(session)}/computer-use`, { body });
            client.refreshSessions();
            onClose();
        } catch (cause) {
            setError(cause instanceof Error ? cause.message : 'Could not save desktop access.');
            setSaving(false);
        }
    }
    return (
        <Dialog open onOpenChange={open => { if (!open && !saving) onClose(); }}>
            <DialogContent title="Computer Use" description={`Desktop access for ${session}`} frosted focus="self"
                footer={<>
                    <Button size="md" disabled={saving} onClick={onClose}>{readOnly ? 'Close' : 'Cancel'}</Button>
                    {!readOnly && <Button size="md" variant="primary" disabled={saving || unchanged || !!blocked}
                        onClick={() => void save()}>{saving ? 'Saving…' : 'Save changes'}</Button>}
                </>}>
                <ComputerUseOptions initialAccess={status.access} value={readOnly ? status.access : value} onChange={setValue}
                    policy={status.policy} check={check} disabled={readOnly || saving} readOnly={readOnly} />
                {readOnly && <p className="mt-3 border-t border-line pt-3 text-xs text-ink-muted">
                    {managed ? 'The Hub administrator manages access through the session allowlist.'
                        : stale ? 'Desktop access changed. Reopen this dialog to edit the latest settings.'
                        : 'Stop and disconnect the worker before editing desktop access.'}
                </p>}
                {error && <p role="alert" className="mt-2 text-sm text-danger">{error}</p>}
            </DialogContent>
        </Dialog>
    );
}
