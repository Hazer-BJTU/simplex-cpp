import { Configurations, ConfigurationChoices } from './Configurations.tsx';
import { ComputerUseOptions, desktopOff, useComputerCheck } from './ComputerUse.tsx';
import type { ConfigList } from './Configurations.tsx';
/**
 * @file the session list.
 *
 * Replaces a flat list of rows that showed a coloured dot with a `title`
 * attribute as their only explanation of state. Everything here is spelled out,
 * because the operator's first question — "which of these needs me?" — should
 * not require hovering over eight dots.
 *
 * Below `md` this column becomes a drawer. It is one element with responsive
 * classes rather than two renderings of the list, because a second copy is a
 * second place for the rows to drift apart. Above `md` the column can be
 * collapsed from the status bar; the drawer's own state stays separate.
 */
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import type { SessionDescription } from '../../../ui/index.ts';
import { usePanel } from '../state/usePanel.ts';
import { Button, IconButton } from '../ui/Button.tsx';
import { Glyph } from '../ui/icons.tsx';
import { Dialog, DialogContent, Tooltip } from '../ui/overlays.tsx';
import { useClient } from './ClientContext.tsx';
import { groupSessions } from './sessionGroups.ts';

/** What a session's worker process is doing. */
function describeProcess(session: SessionDescription): { tone: string; label: string } {
    const process = session.process;
    if (!process) return { tone: 'text-ink-faint', label: 'no process' };
    switch (process.state) {
        case 'running':
            return {
                tone: 'text-ok',
                label: 'running',
            };
        case 'starting':
            return { tone: 'text-warn', label: 'starting' };
        case 'stopping':
            return { tone: 'text-warn', label: 'stopping' };
        case 'exited':
            return {
                tone: 'text-ink-muted',
                label: `exited${process.exit_code === null ? '' : ` (${process.exit_code})`}`,
            };
        case 'failed':
            return {
                tone: 'text-danger',
                label: `failed${process.error ? `: ${process.error}` : ''}`,
            };
        default:
            return { tone: 'text-ink-muted', label: process.state };
    }
}

/** One row. */
function SessionRow({ session, selected, onSelect, children }: {
    session: SessionDescription;
    selected: boolean;
    onSelect: () => void;
    children?: ReactNode;
}) {
    const process = describeProcess(session);
    // An open approval is the one thing that must not go unnoticed: it blocks a
    // tool call until it is answered or its deadline passes.
    const pending = session.confirmations.filter((prompt) => prompt.settled_at === null).length;
    const questions = session.pending_questions ?? 0;

    return (
        <li>
            <button
                type="button"
                onClick={onSelect}
                aria-current={selected ? 'true' : undefined}
                data-testid="session-row"
                data-session={session.session_id}
                className={`w-full rounded-md px-2.5 py-2 text-left transition-colors
                    ${selected
                        ? 'bg-subtle text-ink ring-1 ring-inset ring-line-strong'
                        : 'hover:bg-subtle focus-visible:bg-subtle'}`}
            >
                <span className="flex items-center gap-2">
                    <span className="truncate font-mono text-sm font-medium">
                        {session.session_id}
                    </span>
                    {pending > 0 && (
                        <span
                            data-testid="pending-approval"
                            className="inline-flex shrink-0 items-center gap-0.5 rounded-full
                                bg-warn-soft px-1.5 text-xs font-semibold text-warn ring-1
                                ring-inset ring-warn-line"
                            title={`${pending} tool call(s) waiting for a decision`}
                        >
                            <Glyph name="approval" size="sm" />
                            {pending}
                        </span>
                    )}
                    {questions > 0 && (
                        <span
                            data-testid="pending-question"
                            className="inline-flex shrink-0 items-center gap-0.5 rounded-full
                                bg-subtle px-1.5 text-xs font-semibold text-ink ring-1
                                ring-inset ring-line-strong"
                            title={`${questions} question(s) waiting for an answer`}
                        >
                            <Glyph name="question" size="sm" />
                            {questions}
                        </span>
                    )}
                    <span className="flex-1" />
                    <span className={`shrink-0 text-xs
                        ${selected ? 'text-ink-muted' : 'text-ink-faint'}`}>
                        {session.connected ? 'worker attached' : 'worker away'}
                    </span>
                </span>
                <span className={`mt-0.5 block truncate text-xs
                    ${selected ? 'text-ink-muted' : process.tone}`}>
                    {process.label}{session.kind === 'headless' ? ` · subagent of ${session.subagent?.parent} · ${session.subagent?.lifecycle}` : ''}
                </span>
            </button>
            {children}
        </li>
    );
}

export function SessionList({ open, onClose, collapsed }: {
    /** Below `md`, whether the drawer is showing. Ignored on a wide screen. */
    open: boolean;
    onClose: () => void;
    /** Above `md`, whether the column is hidden. Ignored below `md`. */
    collapsed: boolean;
}) {
    const client = useClient();
    const sessions = usePanel((state) => state.sessions);
    const selected = usePanel((state) => state.selected);
    const [subagentsOpen, setSubagentsOpen] = useState(false);
    const [focusedFamily, setFocusedFamily] = useState<string | null>(null);
    const familyList = useRef<HTMLDivElement>(null);
    // Only explicit navigation opens/scrolls the section; event updates never do.
    useEffect(() => {
        if (!subagentsOpen || !focusedFamily) return;
        const group = [...(familyList.current?.querySelectorAll<HTMLElement>('[data-family]') ?? [])]
            .find(element => element.dataset.family === focusedFamily);
        group?.scrollIntoView({ block: 'nearest' });
        group?.focus({ preventScroll: true });
        setFocusedFamily(null);
    }, [subagentsOpen, focusedFamily]);
    const [creating, setCreating] = useState(false);
    const [error, setError] = useState('');
    const [configuring, setConfiguring] = useState(false);
    const configurationsButton = useRef<HTMLButtonElement>(null);
    const [configs, setConfigs] = useState<ConfigList>({ launch: [], worker: [] });
    const [launch, setLaunch] = useState('local');
    const [worker, setWorker] = useState('default');
    const [loadingConfigs, setLoadingConfigs] = useState(false);
    const [submitting, setSubmitting] = useState(false);
    const [access, setAccess] = useState(desktopOff);
    const policy = configs.computerUse;
    const canGrant = policy?.authorization === 'session';
    const check = useComputerCheck(creating && !loadingConfigs && canGrant
        ? { launchConfig: launch, workerConfig: worker } : null);
    const blocked = access.observe && (!canGrant || !check || !!check.observationBlocked
        || (!!check.inputBlocked && (access.mouse || access.keyboard)));
    useEffect(() => {
        setAccess(desktopOff);
        if (!creating) return;
        let disposed = false;
        setLoadingConfigs(true);
        client.rest.request<ConfigList>('GET', '/api/configurations').then(list => {
            if (!disposed) setConfigs(list);
        }).catch(cause => { if (!disposed) setError(String(cause)); })
            .finally(() => { if (!disposed) setLoadingConfigs(false); });
        return () => { disposed = true; };
    }, [creating, client]);

    const { main, groups } = groupSessions(sessions, selected);
    const familiesByRoot = new Map(groups.map(group => [group.root, group]));
    const subagents = groups.flatMap(group => group.sessions);
    const pendingSubagents = groups.reduce((sum, group) => sum + group.pending, 0);
    const runningSubagents = subagents.filter(session => session.process?.state === 'running').length;

    async function create(event: FormEvent<HTMLFormElement>): Promise<void> {
        event.preventDefault();
        const field = event.currentTarget.elements.namedItem('session');
        if (!(field instanceof HTMLInputElement)) return;
        const id = field.value.trim();
        if (!id) return;
        setError('');
        if (blocked || submitting || loadingConfigs || !configs.launch.includes(launch) || !configs.worker.includes(worker)) return;
        setSubmitting(true);
        const ok = await client.createSession(id, { launchConfig: launch, workerConfig: worker }, access.observe ? access : undefined);
        setSubmitting(false);
        if (!ok) {
            setError(`could not create "${id}"`);
            return;
        }
        setCreating(false);
        onClose();
        client.select(id);
    }

    return (
        <>
            {/* The backdrop exists only while the drawer does, and only below
                `md`: on a wide screen the sidebar is a column and there is
                nothing to dismiss. */}
            {open && (
                <button
                    type="button"
                    aria-label="close the session list"
                    onClick={onClose}
                    className="fixed inset-0 z-30 animate-fade bg-scrim md:hidden"
                />
            )}
            <aside
                id="session-list"
                aria-label="sessions"
                data-testid="session-list"
                data-panel-frame="sunken"
                data-open={open ? 'true' : 'false'}
                data-collapsed={collapsed ? 'true' : 'false'}
                className={`${open ? 'flex' : 'hidden'} fixed inset-y-0 left-0 z-40 w-72
                    animate-drawer flex-col border-r border-line bg-sunken md:static md:z-auto
                    ${collapsed ? 'md:hidden' : 'md:flex'} md:w-64 md:animate-none`}
            >
                <div className="flex items-center gap-1 px-2 py-2">
                    <h2 className="px-1 text-xs font-semibold uppercase tracking-wide text-ink-muted">
                        sessions
                    </h2>
                    <span className="flex-1" />
                    <Tooltip label="Edit launch and worker configurations">
                        <IconButton
                            ref={configurationsButton}
                            label="Configurations"
                            onClick={() => setConfiguring(true)}
                        >
                            <Glyph name="options" />
                        </IconButton>
                    </Tooltip>
                    <Tooltip label="Ask the hub for the session list again">
                        <IconButton
                            label="Refresh the session list"
                            onClick={() => client.refreshSessions()}
                        >
                            <Glyph name="refresh" />
                        </IconButton>
                    </Tooltip>
                    <Tooltip label="Create a session">
                        <IconButton
                            label="Create a session"
                            onClick={() => { setCreating(true); setError(''); }}
                        >
                            <Glyph name="new-session" />
                        </IconButton>
                    </Tooltip>
                    <IconButton
                        label="Close the session list"
                        onClick={onClose}
                        className="md:hidden"
                    >
                        <Glyph name="close" />
                    </IconButton>
                </div>

                <div className="min-h-0 flex-1 overflow-y-auto">
                    {main.length === 0 ? (
                        <div className="px-4 py-6 text-center" data-testid="sessions-empty">
                            <Glyph name="empty-list" size="lg" className="mx-auto text-ink-faint" />
                            <p className="mt-2 text-sm font-medium text-ink">No main sessions yet</p>
                            <p className="mt-1 text-xs text-ink-muted">
                                A session is one worker and its transcript. Create one, then start its
                                worker to talk to it.
                            </p>
                            <Button
                                variant="primary"
                                size="md"
                                className="mt-3"
                                onClick={() => setCreating(true)}
                            >
                                Create a session
                            </Button>
                        </div>
                    ) : (
                        <ul className="space-y-1 px-2 pb-2" data-testid="main-sessions">
                            {main.map((session) => {
                                const family = familiesByRoot.get(session.session_id);
                                return (
                                    <SessionRow
                                        key={session.session_id}
                                        session={session}
                                        selected={session.session_id === selected}
                                        onSelect={() => { onClose(); client.select(session.session_id); }}
                                    >
                                        {family && (
                                            <button
                                                type="button"
                                                className="ml-2.5 rounded px-1 py-1 text-xs text-ink-muted hover:bg-subtle"
                                                aria-label={`Show subagents of ${session.session_id}`}
                                                onClick={() => {
                                                    setSubagentsOpen(true);
                                                    setFocusedFamily(session.session_id);
                                                }}
                                            >
                                                {family.sessions.length} subagents
                                                {family.pending > 0
                                                    && <span className="ml-1 text-warn">· {family.pending} awaiting approval</span>}
                                            </button>
                                        )}
                                    </SessionRow>
                                );
                            })}
                        </ul>
                    )}
                </div>
                {subagents.length > 0 && (
                    <section className="flex min-h-0 max-h-[45%] shrink-0 flex-col border-t border-line" aria-label="Subagents">
                        <button
                            type="button"
                            aria-expanded={subagentsOpen}
                            aria-controls="subagent-families"
                            className="flex shrink-0 flex-wrap items-center gap-2 px-3 py-3 text-left text-xs text-ink-muted hover:bg-subtle"
                            onClick={() => setSubagentsOpen(value => !value)}
                        >
                            <Glyph name={subagentsOpen ? 'chevron-down' : 'chevron-right'} size="sm" />
                            <span className="font-semibold">Subagents · {subagents.length}</span>
                            <span>{runningSubagents} running</span>
                            {pendingSubagents > 0 && <span className="text-warn">{pendingSubagents} awaiting approval</span>}
                        </button>
                        <div id="subagent-families" ref={familyList} hidden={!subagentsOpen}
                            className="min-h-0 overflow-y-auto px-2 pb-2">
                            {groups.map(group => (
                                <div key={group.root} data-family={group.root} tabIndex={-1}
                                    className="mb-2 rounded focus:outline-none focus:ring-1 focus:ring-line-strong">
                                    <h3 className="break-all px-2.5 py-2 text-xs font-semibold text-ink-muted">
                                        {group.root}
                                        {!sessions.has(group.root) && ' · parent unavailable'}
                                    </h3>
                                    <ul className="space-y-1">
                                        {group.sessions.map(session => (
                                            <SessionRow key={session.session_id} session={session}
                                                selected={session.session_id === selected}
                                                onSelect={() => { onClose(); client.select(session.session_id); }} />
                                        ))}
                                    </ul>
                                </div>
                            ))}
                        </div>
                    </section>
                )}
            </aside>
            <Configurations open={configuring} onClose={() => {
                setConfiguring(false);
                requestAnimationFrame(() => configurationsButton.current?.focus());
            }} />
            <Dialog open={creating} onOpenChange={(value) => {
                setCreating(value);
                if (!value) setError('');
            }}>
                <DialogContent
                    frosted
                    title="Create a session"
                    description="Choose an ID for a new conversation. You can start its worker afterward."
                    footer={<div className="flex w-full justify-end gap-2 border-t border-line pt-3">
                        <Button variant="ghost" className="mr-auto" aria-label="Edit configurations" title="Edit configurations"
                            disabled={submitting} onClick={() => { setCreating(false); setConfiguring(true); }}>
                            <Glyph name="options" size="sm" /><span className="hidden sm:inline">Edit configurations</span>
                        </Button>
                        <Button onClick={() => setCreating(false)} disabled={submitting} size="md">Cancel</Button>
                        <Button type="submit" form="create-session" variant="primary" size="md"
                            disabled={blocked || loadingConfigs || submitting || !configs.launch.includes(launch) || !configs.worker.includes(worker)}>
                            Create session
                        </Button>
                    </div>}
                >
                    <form id="create-session" onSubmit={(event) => { void create(event); }} className="space-y-3 sm:space-y-4">
                        <div>
                            <label htmlFor="new-session-id" className="block text-sm font-medium text-ink">
                                Session ID
                            </label>
                            <input
                                id="new-session-id"
                                name="session"
                                autoFocus
                                aria-label="new session id"
                                placeholder="e.g. project-notes"
                                pattern="[A-Za-z0-9_-]{1,128}"
                                maxLength={128}
                                required
                                title="1-128 characters of letters, digits, underscore or dash"
                                className="session-id-input mt-2 h-10 w-full rounded-md border border-line-strong
                                    bg-surface px-3 font-mono text-sm text-ink
                                    focus:border-ink-muted focus:outline-none"
                            />
                            <p className="mt-2 text-xs text-ink-muted">
                                Use letters, numbers, hyphens, or underscores.
                            </p>
                        </div>
                        <ConfigurationChoices list={configs} launch={launch} worker={worker}
                            onLaunch={value => { setLaunch(value); setAccess(desktopOff); }}
                            onWorker={value => { setWorker(value); setAccess(desktopOff); }} disabled={loadingConfigs || submitting} />
                        {canGrant && <div className="border-t border-line pt-3">
                            <ComputerUseOptions value={access} onChange={setAccess} policy={policy} check={check}
                                disabled={loadingConfigs || submitting} />
                        </div>}
                        {error && <p role="alert" className="text-sm text-danger">{error}</p>}
                    </form>
                </DialogContent>
            </Dialog>
        </>
    );
}
