import { SkillStore } from '../skills/store.ts';
import { skillRoutes } from '../skills/routes.ts';
import { sessionStateBackend } from '../launch/config-file.ts';
import type { SessionResponse, SessionListResponse, RemovedResponse, LogsResponse, SupervisorResult, SnapshotView, HistoryInputCursor } from '../../ui/protocol.ts';
import type { RecoveryResponse } from '../../ui/rest.ts';
import { diagnosticPreview, utf8Prefix } from '../protocol/display.ts';
import { approvalArgumentPreview } from '../protocol/approval-preview.ts';
import { approvalSnapshot } from '../protocol/approval-snapshot.ts';
import { readAnswer } from '../worker/answers.ts';
import { answerQuery } from '../../shared/answers.ts';
import { randomUUID } from 'node:crypto';
import { ConfigurationStore, configError } from '../configurations/store.ts';
import { desktopAccess, panelPolicy, requestedGrant } from '../computer/access.ts';
import { checkBeforeSave, profileCheck, requireProfile, snapshotCheck } from '../computer/profile.ts';
import { configurationRoutes } from '../configurations/routes.ts';
import { selection, snapshotConfigs } from '../configurations/session.ts';
/**
 * @file the hub's own client protocol: JSON API plus a panel WebSocket.
 *
 * This is *not* the worker protocol. A browser never speaks
 * docs/core/worker-protocol.md directly: it must not be able to choose
 * `confirmation.mode: approve` on the worker-facing channel, and the worker
 * socket is a deployment-trusted endpoint. The hub therefore owns the trust
 * boundary and exposes its own versioned protocol, documented in
 * docs/hub/hub-protocol.md.
 *
 * Every message carries `v: 1`. Unknown message types are ignored and unknown
 * fields are preserved, so a newer panel can talk to an older hub and vice
 * versa. Worker display events are normalized before retention/forwarding; the panel
 * renders bounded projections rather than canonical worker records.
 *
 * The message shapes are not declared here: they come from
 * `ui/protocol.ts` (re-exported by the panel compatibility path), so what this file
 * sends and what the browser expects cannot drift apart without a type error.
 */
import { existsSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { WebSocketServer } from 'ws';
import type { RawData, WebSocket } from 'ws';
import { authorizePanel, presentedToken, safeEqual } from '../http/auth.ts';
import { readJsonBody, sendError, sendJson } from '../http/server.ts';
import type { UpgradeContext, UpgradeHandler } from '../http/server.ts';
import type { RouteHandler } from '../http/router.ts';
import type { SubagentService } from '../subagents/service.ts';
import { isSubagentId } from '../state/session-id.ts';
import { sessionDir } from '../launch/config-render.ts';
import { sessionStateDirectory } from '../launch/config-file.ts';
import { normalizeSpec } from '../launch/spec.ts';
import { buildPayload, buildSignal, newRequestId } from '../protocol/messages.ts';
import type { PayloadEnvelope, SignalEnvelope } from '../protocol/messages.ts';
import type { PlanStore } from '../state/plan.ts';
import type { QuestionStore } from '../state/questions.ts';
import { isValidSessionId } from '../state/session-id.ts';
import type { Session, SessionRegistry } from '../state/registry.ts';
import type { HubState, PersistableSession } from '../state/persist.ts';
import type { TranscriptStore } from '../state/transcript.ts';
import type { WorkerSupervisor } from '../launch/supervisor.ts';
import { SessionBusyError } from '../launch/supervisor.ts';
import type { WorkerConnection, ForwardedEnvelope } from '../worker/connection.ts';
import type { PendingConfirmation } from '../worker/confirmation.ts';
import { checkEnvelope } from '../../shared/guards.ts';
import { PANEL_VERSION, SESSIONLESS_MESSAGE_TYPES } from '../../shared/protocol.ts';
import type {
    Capability,
    ConfirmationOutcome,
    HubMessage,
    HubMetadata,
    PanelMessage,
    SessionDescription,
    SessionSpec,
    WorkerEnvelope,
} from '../../shared/protocol.ts';
import type { HubConfig } from '../config.ts';
import type { Logger } from '../log.ts';

// The version lives in `ui/protocol.ts` so the hub and the panel cannot
// disagree about it. Re-exported because this module is where a reader expects
// to find it, and because that is the name every message is stamped with.
export { PANEL_VERSION };

/** Largest on-disk artifact the snapshot viewer will read. */
const SNAPSHOT_MAX_MIB = 8;
const SNAPSHOT_MAX_BYTES = SNAPSHOT_MAX_MIB * 1024 * 1024;

/** Maximum pending outbound frame bytes for one panel connection. */
export const PANEL_MAX_BUFFERED_BYTES = 4 * 1024 * 1024;
/** Hard encoded JSON ceiling; aggregate previews must fit beneath it. */
export const PANEL_FRAME_BYTES = 2 * 1024 * 1024;

/** Target serialized size of replay pages, leaving room for other panel traffic. */
export const PANEL_REPLAY_PAGE_BYTES = 512 * 1024;

/** Log lines returned by one explicit logs request. */
const LOG_TAIL_DEFAULT = 200;
const LOG_TAIL_MAX = 2000;

export type { SnapshotView } from '../../ui/protocol.ts';

/** One connected panel client. */
export interface PanelClient {
    ws: WebSocket;
    subscriptions: Set<string>;
    /** Generation tokens invalidate pending replay work on replacement/unsubscribe. */
    replays: Map<string, object>;
    openedAt: string;
    remote: string | undefined;
}

/** A refusal from an input or signal attempt. */
type SendFailure = { ok: false; error: string };

/** The observer hooks the rest of the hub reports through. */
export interface PanelHooks {
    onEvent(envelope: ForwardedEnvelope, connection: WorkerConnection): void;
    onPrompt(prompt: PendingConfirmation): void;
    onPromptSettled(prompt: PendingConfirmation, outcome: ConfirmationOutcome): void;
    onProcessChange(session: Session, record: unknown): void;
    onConnectionChange(session: Session, connection: WorkerConnection | null): void;
}

/** The panel API facade. */
export interface PanelApi {
    version: number;
    hooks: PanelHooks;
    upgrade: UpgradeHandler;
    routes: Record<string, RouteHandler>;
    broadcast(message: HubMessage): void;
    broadcastSession(session: Session): void;
    broadcastPlan(session: string): void;
    broadcastQuestions(session: string): void;
    /** Number of connected panel clients, for diagnostics and tests. */
    clientCount(): number;
    close(): void;
}

/** Everything `createPanelApi` needs. */
export interface PanelApiOptions {
    config: HubConfig;
    log: Logger;
    registry: SessionRegistry;
    supervisor: WorkerSupervisor;
    subagents?: SubagentService;
    transcripts: TranscriptStore;
    state: HubState;
    plans: PlanStore;
    questions: QuestionStore;
    /** Metadata for `welcome` and `/api/meta`. */
    meta: () => HubMetadata;
    /** Persistence hook, called for a debounced save. */
    onSessionsChanged?: ((sessions: PersistableSession[]) => void) | undefined;
}

/**
 * Build the panel API: REST routes, the panel WebSocket, and the observer hooks
 * the rest of the hub reports through.
 */
export function createPanelApi({
    config, log, registry, supervisor, subagents, transcripts, state, plans, questions, meta,
    onSessionsChanged,
}: PanelApiOptions): PanelApi {
    const configurations = new ConfigurationStore(config);
    const clients = new Set<PanelClient>();
    const wss = new WebSocketServer({
        noServer: true,
        maxPayload: 4 * 1024 * 1024,
        perMessageDeflate: false,
    });

    /** Rebuild aggregate previews from pending calls, without changing snapshot state. */
    function displaySnapshot(message: HubMessage): HubMessage {
        return approvalSnapshot(message, PANEL_FRAME_BYTES, (prompt, argumentBytes) => {
            const pending = registry.get(prompt.session_id)?.prompts.get(prompt.confirmation_id);
            if (pending) {
                const preview = pending.describe(argumentBytes);
                if (preview.worker_id === prompt.worker_id && preview.run_id === prompt.run_id
                    && preview.received_at === prompt.received_at) return preview;
            }
            // A caller-supplied or stale description has no pending authority.
            // Bound its display copy while preserving original size metadata.
            const preview = approvalArgumentPreview(prompt.call.arguments, argumentBytes);
            return { ...prompt, arguments_truncated: true,
                arguments_bytes: prompt.arguments_bytes ?? preview.originalBytes,
                call: { ...prompt.call, arguments: preview.value } };
        });
    }

    /**
     * Send one versioned message within this client's outbound byte budget.
     *
     * Account for the complete UTF-8 JSON and unmasked WebSocket frame header
     * before enqueueing. Terminate an overloaded connection immediately: a
     * graceful close would wait behind the same data its peer is not reading.
     * The panel recovers through reconnect/replay rather than silent drops.
     */
    function send(
        client: PanelClient,
        message: HubMessage,
        onSent?: (error?: Error) => void,
    ): boolean {
        if (client.ws.readyState !== client.ws.OPEN) return false;
        // Invalid input errors must not echo a complete executable payload as
        // diagnostics and create another oversized outbound frame.
        if (message.type === 'error' && message.request !== undefined) {
            message = { ...message, request: diagnosticPreview(message.request) };
        }
        message = displaySnapshot(message);
        let text = JSON.stringify({ v: PANEL_VERSION, ...message });
        if (Buffer.byteLength(text) > PANEL_FRAME_BYTES) {
            // An indivisible legacy bulk snapshot is not slow-reader backlog.
            // Keep the connection usable and report the omitted display; modern
            // transcript clients use paged subscriptions, full session/log data
            // remains available through authenticated REST.
            text = JSON.stringify({ v: PANEL_VERSION, type: 'error', error: 'display_snapshot_too_large',
                message: 'Display snapshot exceeds 2 MiB; use paged replay or the REST session/log endpoints.',
                request: { type: message.type } });
        }
        const payloadBytes = Buffer.byteLength(text, 'utf8');
        const headerBytes = payloadBytes <= 125 ? 2 : payloadBytes <= 65535 ? 4 : 10;
        const bufferedBytes = client.ws.bufferedAmount;
        if (bufferedBytes + payloadBytes + headerBytes > PANEL_MAX_BUFFERED_BYTES) {
            clients.delete(client);
            log.warn(`terminating panel connection from ${client.remote ?? 'unknown'}: `
                + `outbound backlog ${bufferedBytes} bytes plus frame `
                + `${payloadBytes + headerBytes} bytes exceeds ${PANEL_MAX_BUFFERED_BYTES} bytes`);
            client.ws.terminate();
            return false;
        }
        client.ws.send(text, onSent);
        return true;
    }

    /** Await a local socket write, not an acknowledgement from the panel. */
    function sendReplayPage(client: PanelClient, message: HubMessage): Promise<boolean> {
        return new Promise((resolve) => {
            const admitted = send(client, message, (error) => resolve(!error));
            if (!admitted) resolve(false);
        });
    }

    /** Bounded diagnostic log tail for snapshots; the captured log is unchanged. */
    function displayLogs(session: Session, limit: number): string[] {
        const original = supervisor.logs(session, { limit });
        const result: string[] = [];
        let bytes = 0;
        let omitted = false;
        for (const line of [...original].reverse()) {
            const prefix = utf8Prefix(line, 8192);
            const preview = prefix === line ? line : `${prefix} [log preview shortened]`;
            const size = Buffer.byteLength(JSON.stringify(preview)) + 1;
            if (bytes + size > 256 * 1024 - 128) { omitted = true; break; }
            result.unshift(preview);
            bytes += size;
        }
        if (omitted) result.unshift('[older log lines omitted from this display tail]');
        return result;
    }

    /**
     * Replay in receive order before attaching live session traffic.
     *
     * One page is written at a time, so splitting a large transcript cannot
     * itself flood the outbound queue. New events received during a write are
     * picked up from the transcript before the final reply. Generation tokens
     * stop an older subscription after replacement, unsubscribe, or close.
     */
    async function replaySubscription(
        client: PanelClient,
        session: Session,
        since: number,
        requestId?: string,
        replace = false,
    ): Promise<void> {
        const generation = {};
        client.replays.set(session.id, generation);
        client.subscriptions.delete(session.id);
        const transcript = transcripts.get(session.id);
        let cursor = since;
        let first = true;
        const current = () => clients.has(client)
            && client.replays.get(session.id) === generation
            && registry.get(session.id) === session;
        const reply = (events: WorkerEnvelope[], latest: number, more: boolean): HubMessage => displaySnapshot({
            type: 'subscribed', session: describeForPanel(session),
            plan: plans.read(session.id),
            questions: questions.list(session.id),
            transcript: events,
            logs: displayLogs(session, LOG_TAIL_DEFAULT),
            latest, replay_more: more,
            ...(replace && first ? { replay_reset: true } : {}),
            transcript_epoch: meta().transcript_epoch,
            ...(requestId === undefined ? {} : { request_id: requestId }),
        });

        while (current()) {
            const retained = asEnvelopes(transcript.since(cursor));
            if (retained.length === 0) {
                // No suspension between enabling live delivery and enqueueing
                // this final frame: subsequent live events follow it on wire.
                client.replays.delete(session.id);
                client.subscriptions.add(session.id);
                send(client, reply([], transcript.sequence, false));
                return;
            }
            let offset = 0;
            while (offset < retained.length && current()) {
                const page: WorkerEnvelope[] = [];
                // Reserve the largest safe cursor and the longest replay flag
                // plus the maximum frame header. Count encoded envelopes once.
                let bytes = Buffer.byteLength(JSON.stringify({
                    v: PANEL_VERSION, ...reply([], Number.MAX_SAFE_INTEGER, false),
                }), 'utf8') + 10;
                while (offset < retained.length) {
                    const event = retained[offset]!;
                    const added = Buffer.byteLength(JSON.stringify(event), 'utf8')
                        + (page.length > 0 ? 1 : 0);
                    if (page.length > 0 && bytes + added > PANEL_REPLAY_PAGE_BYTES) break;
                    // A single larger envelope still makes progress, subject
                    // to the same hard 4 MiB send budget as every other frame.
                    page.push(event);
                    bytes += added;
                    offset += 1;
                }
                const next = page.at(-1)!.hub_sequence!;
                const written = await sendReplayPage(client, reply(page, next, true));
                if (!written) return;
                cursor = next;
                first = false;
            }
        }
    }

    /** Send to every client subscribed to a session. */
    function broadcastToSession(sessionId: string, message: HubMessage): void {
        for (const client of clients) {
            if (client.subscriptions.has(sessionId)) send(client, message);
        }
    }

    /** One description for panel consumers, including its pending questions. */
    function describeForPanel(session: Session): SessionDescription {
        const description = session.describe();
        if (session.kind === 'ordinary' && config.computerUse.enabled) {
            description.computer_use = {
                policy: panelPolicy(config.computerUse),
                access: desktopAccess(config.computerUse, session),
                ...(config.computerUse.authorization === 'session' ? { revision: session.computerUseRevision } : {}),
            };
        }
        if (session.kind === 'ordinary' && (!session.process || ['exited', 'failed'].includes(session.process.state))
            && supervisor.hasChildJobs?.(session)) description.child_job_cleanup_pending = true;
        return { ...description, pending_questions: questions.count(session.id) };
    }

    /** Publish the current pending-question set for one session. */
    function broadcastQuestions(session: string): void {
        broadcastToSession(session, { type: 'questions', session, questions: questions.list(session) });
    }

    /** Send to every connected panel client. */
    function broadcast(message: HubMessage): void {
        for (const client of clients) send(client, message);
    }

    /** Terminal child outcomes belong to parent RPCs, not the panel session list. */
    function isListed(session: Session): boolean {
        return session.kind !== 'headless' || session.subagent?.lifecycle !== 'stopped';
    }

    /** Apply the same visibility policy to REST, list replies and reconnects. */
    function listedSessions() {
        return registry.list().filter(isListed).map(describeForPanel);
    }

    /** Remove successfully cleaned children immediately, including on late notifications. */
    function broadcastSession(session: Session): void {
        if (isListed(session)) {
            broadcast({ type: 'session', session: describeForPanel(session) });
        } else {
            broadcast({ type: 'session_removed', session: session.id });
        }
    }

    /**
     * Persist the session list after a change.
     *
     * Process changes are written immediately: adoption after a hub restart
     * depends on the recorded pid, and a worker that starts and outlives a
     * crash must not be lost to a pending debounce.
     */
    function persist({ immediate = false }: { immediate?: boolean } = {}): void {
        const sessions = registry.list();
        if (immediate) state.flush(sessions);
        else onSessionsChanged?.(sessions);
    }

    /** Never acknowledge or broadcast a grant that could not be persisted. */
    function saveAccess(session: Session, grant: Session['computerUse']): void {
        const previous = session.computerUse;
        session.computerUse = grant;
        if (!state.flush(registry.list())) {
            session.computerUse = previous;
            throw configError('Could not save desktop access. Check Hub storage.', 500);
        }
        session.computerUseRevision = randomUUID();
    }

    /** REST and WebSocket creation have exactly the same grant and snapshot checks. */
    function createOrdinary(id: string, spec: SessionSpec, request: unknown): Session {
        const grant = request === undefined ? undefined : requestedGrant(config.computerUse, request);
        const selected = selection(spec);
        if (grant && !selected) throw configError('Select launch and worker configurations for desktop access');
        function register(): undefined {
            const session = registry.create(id, spec);
            try {
                if (grant) saveAccess(session, grant);
                else persist({ immediate: true });
            } catch (error) {
                registry.remove(id);
                throw error;
            }
        }
        // Missing hub.json can leave an orphaned snapshot with no registered owner.
        if (selected) snapshotConfigs(configurations, id, selected, true, { check: checkBeforeSave(config, grant), commit: register });
        else register();
        const session = registry.require(id);
        broadcastSession(session);
        return session;
    }

    /** Delete restorable history before forgetting an inactive session ID. */
    async function removeSession(session: Session): Promise<void> {
        // For managed sessions, target cleanup must succeed before forgetting
        // the Hub-local reference. Failures retain retryable cleanup intent.
        await supervisor.removeStorage(session, () => {
            // A failed final registry write must never revive a deleted desktop grant.
            if (session.computerUse) saveAccess(session, undefined);
            questions.cancel(session.id, 'session_removed');
            transcripts.remove(session.id);
            rmSync(sessionDir(config, session.id), { recursive: true, force: true });
            for (const client of clients) {
                client.replays.delete(session.id);
                client.subscriptions.delete(session.id);
            }
            registry.remove(session.id);
            persist({ immediate: true });
            broadcast({ type: 'session_removed', session: session.id });
        });
    }

    // ---------------------------------------------------------------------
    // Observer hooks
    // ---------------------------------------------------------------------

    const hooks: PanelHooks = {
        onEvent: (envelope, connection) => {
            const session = connection.session;
            if (session.kind === 'headless') return;
            if (['history', 'answer', 'answer_error'].includes(envelope.event)) {
                // A history reply is control traffic. Forward it live, but do
                // not spend retained transcript slots or JSONL space on it.
                envelope.hub_sequence = transcripts.get(session.id).sequence;
            } else {
                transcripts.get(session.id).append(envelope);
            }
            if (envelope.event === 'ready' || envelope.event === 'status') {
                broadcastSession(session);
            }
            if (envelope.event === 'input_admitted') {
                if (session.noteRequestAdmitted(envelope.request_id)) {
                    broadcastToSession(session.id, {
                        type: 'request',
                        session: session.id,
                        request: session.requests.get(envelope.request_id) as never,
                    });
                }
            } else if (envelope.event === 'input_rejected') {
                const data = envelope.data as { request_id?: unknown; message?: unknown } | null;
                const requestId = data?.request_id;
                if (typeof requestId === 'string'
                    && session.noteRequestRejected(requestId,
                        typeof data?.message === 'string' ? data.message : null)) {
                    broadcastToSession(session.id, {
                        type: 'request',
                        session: session.id,
                        request: session.requests.get(requestId) as never,
                    });
                }
            }
            broadcastToSession(session.id, {
                type: 'event',
                session: session.id,
                hub_seq: envelope.hub_sequence ?? 0,
                envelope,
            });
        },

        /**
         * A confirmation goes to *every* client, not only the subscribers of its
         * session.
         *
         * This was subscription-scoped, and that made an approval impossible to
         * answer whenever the operator happened to be looking at another
         * session: the prompt was broadcast to a set the client was not in, so
         * the only trace of it was a count badge, and the worker's own deadline
         * denied it. An approval is the one thing that must not be missed, and
         * every client on this socket already shares the panel token, so
         * widening the audience grants no authority that was not already there.
         */
        onPrompt: (prompt) => {
            broadcast({
                type: 'confirmation',
                session: prompt.session.id,
                open: true,
                confirmation: prompt.describe(),
            });
            broadcastSession(prompt.session);
        },

        onPromptSettled: (prompt, outcome) => {
            broadcast({
                type: 'confirmation',
                session: prompt.session.id,
                open: false,
                outcome,
                confirmation: prompt.describe(),
            });
            broadcastSession(prompt.session);
        },

        onProcessChange: (session) => {
            broadcastToSession(session.id, {
                type: 'process',
                session: session.id,
                ...(session.lifecycleId ? { lifecycle_id: session.lifecycleId } : {}),
                process: session.process?.describe() ?? null,
            });
            broadcastSession(session);
            persist({ immediate: true });
        },

        onConnectionChange: (session, connection) => {
            broadcastToSession(session.id, {
                type: 'connection',
                session: session.id,
                connected: connection !== null,
                identity: {
                    state: session.identity.state,
                    worker_id: session.identity.workerId,
                    since: session.identity.since,
                },
            });
            broadcastSession(session);
        },
    };

    // ---------------------------------------------------------------------
    // Shared helpers
    // ---------------------------------------------------------------------

    /** Load a session or send a 404. */
    function requireSession(res: Parameters<typeof sendError>[0], sessionId: string, allowHeadless = false): Session | null {
        if (!isValidSessionId(sessionId)) {
            sendError(res, 400, 'invalid_session', 'session id must be 1-128 [A-Za-z0-9_-]');
            return null;
        }
        const session = registry.get(sessionId);
        if (session?.kind === 'headless' && !allowHeadless) {
            sendError(res, 403, 'headless_restricted', 'headless workers are controlled by their direct parent');
            return null;
        }
        if (!session) {
            sendError(res, 404, 'unknown_session', `unknown session "${sessionId}"`);
            return null;
        }
        return session;
    }

    /**
     * Check a session spec before the session is stored.
     *
     * A spec that cannot produce a worker is refused here, while the operator is
     * still looking at the form, instead of being persisted and only surfacing
     * later as a start failure. What gets stored is deliberately unchanged: the
     * defaults are applied at start, which is also when the resolved spec is
     * echoed back to the panel.
     *
     * @returns an error message, or null when the spec is usable.
     */
    function checkSpec(rawSpec: unknown): string | null {
        if (rawSpec === undefined || rawSpec === null) return null;
        if (typeof rawSpec !== 'object' || Array.isArray(rawSpec)) {
            return 'spec must be a JSON object';
        }
        try {
            normalizeSpec(config, rawSpec);
            return null;
        } catch (error) {
            return error instanceof Error ? error.message : String(error);
        }
    }

    /**
     * Re-type a replayed transcript for the wire.
     *
     * The transcript store measures envelopes — it needs `bytes` and writes
     * `hub_sequence` — so its element type is narrower than the envelope the
     * panel receives. They are the same objects; only the declared view differs.
     */
    function asEnvelopes(items: unknown[]): WorkerEnvelope[] {
        return items as WorkerEnvelope[];
    }

    /** Read the tail of a session's on-disk snapshot, read-only. */
    async function readSnapshot(session: Session): Promise<SnapshotView> {
        const managed = await supervisor.managedSnapshot(session);
        if (managed) return { session_id: session.id, ...managed, files: {} };
        let directory: string;
        try {
            directory = sessionStateDirectory(config, session.id);
            const backend = sessionStateBackend(config, session.id);
            const hasJson = existsSync(join(directory, 'state.json'));
            const hasSqlite = existsSync(join(directory, 'state.sqlite3'));
            if (!hasJson && !hasSqlite) {
                return { session_id: session.id, backend, state: null, readable: null, files: {},
                    state_error: 'no state has been persisted for this session yet' };
            }
            if (backend === 'sqlite') {
                return { session_id: session.id, backend: 'sqlite', state: null, readable: null, files: {},
                    state_error: 'SQLite inspection requires a managed launcher; legacy local file inspection cannot decode this store' };
            }
        } catch (error) {
            // Keep the underlying diagnostic (backend conflict, invalid config)
            // instead of collapsing every failure into a missing directory.
            const detail = error instanceof Error ? error.message : String(error);
            return { session_id: session.id, state: null, readable: null, files: {},
                state_error: `cannot inspect the session state: ${detail}` };
        }
        const statePath = join(directory, 'state.json');
        const readablePath = join(directory, 'readable.md');
        const result: SnapshotView = { session_id: session.id, backend: 'json', state: null, readable: null, files: {} };
        if (existsSync(statePath)) {
            try {
                if (statSync(statePath).size > SNAPSHOT_MAX_BYTES) {
                    result.state_error = `state.json exceeds the ${SNAPSHOT_MAX_MIB} MiB local snapshot limit. The file is still saved.`;
                } else {
                    result.files.state = statePath;
                    result.state = JSON.parse(readFileSync(statePath, 'utf8'));
                }
            } catch (error) {
                result.state_error = error instanceof Error ? error.message : String(error);
            }
        }
        if (existsSync(readablePath) && statSync(readablePath).size <= SNAPSHOT_MAX_BYTES) {
            result.files.readable = readablePath;
            result.readable = readFileSync(readablePath, 'utf8');
        }
        return result;
    }

    /** Build and send a payload on behalf of the panel. */
    function sendInput(
        session: Session,
        body: { request_id?: unknown; operation?: unknown; content?: unknown; options?: unknown },
    ): { ok: true; request_id: string } | SendFailure {
        const connection = session.connection;
        if (session.closing) return { ok: false, error: 'worker lifecycle is stopping' };
        if (!connection?.isOpen) return { ok: false, error: 'the worker is not connected' };
        if (body.operation === 'compact'
            && (session.workerCapabilities?.workerId !== session.identity.workerId
                || !session.workerCapabilities.names.includes('context-compact'))) {
            return { ok: false, error: 'the current worker has not advertised context-compact' };
        }
        const requestId = typeof body.request_id === 'string' && body.request_id.length > 0
            ? body.request_id
            : newRequestId();
        let payload: PayloadEnvelope;
        try {
            payload = buildPayload({
                operation: (body.operation ?? 'message') as 'message' | 'continue' | 'compact',
                requestId,
                content: body.content,
                options: body.options,
            });
        } catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
        const entry = session.trackRequest(payload.data.request_id, payload.data.operation);
        const sent = connection.sendPayload(payload);
        if (!sent.ok) {
            session.requests.delete(payload.data.request_id);
            return { ok: false, error: sent.error ?? 'the payload was not sent' };
        }
        broadcastToSession(session.id, { type: 'request', session: session.id, request: entry });
        return { ok: true, request_id: payload.data.request_id };
    }

    /** Read-only history queries have their own panel command and no run admission. */
    function sendHistory(session: Session, message: {
        request_id?: string; start?: number; step?: number; limit?: number;
        user_cursor?: HistoryInputCursor;
    }): { ok: true; request_id: string } | SendFailure {
        const connection = session.connection;
        if (session.closing) return { ok: false, error: 'worker lifecycle is stopping' };
        if (!connection?.isOpen) return { ok: false, error: 'the worker is not connected' };
        if (session.workerCapabilities?.workerId !== session.identity.workerId
            || !session.workerCapabilities.names.includes('session-history')) {
            return { ok: false, error: 'the current worker has not advertised session-history' };
        }
        try {
            const payload = buildPayload({
                operation: 'history', requestId: message.request_id ?? newRequestId(),
                ...(message.start === undefined ? {} : { start: message.start }),
                ...(message.step === undefined ? {} : { step: message.step }),
                ...(message.user_cursor === undefined ? {} : { user_cursor: message.user_cursor }),
                ...(message.limit === undefined ? {} : { limit: message.limit }),
            });
            const sent = connection.sendPayload(payload);
            return sent.ok ? { ok: true, request_id: payload.data.request_id }
                : { ok: false, error: sent.error ?? 'the history query was not sent' };
        } catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
    }

    /** Build and send a signal on behalf of the panel. */
    function sendSignal(
        session: Session,
        body: Extract<PanelMessage, { type: 'signal' }>,
    ): { ok: true } | SendFailure {
        const connection = session.connection;
        if (session.closing) return { ok: false, error: 'worker lifecycle is stopping' };
        if (!connection?.isOpen) return { ok: false, error: 'the worker is not connected' };
        const runId = typeof body.run_id === 'string'
            ? body.run_id
            : (body.operation === 'cancel' ? session.lastRunId : undefined);
        let signal: SignalEnvelope;
        try {
            if (body.operation === 'steer') {
                const caps = session.workerCapabilities;
                if (!caps || caps.workerId !== session.identity.workerId || !caps.names.includes('steer')) {
                    return { ok: false, error: 'the current worker does not support steer' };
                }
                if (!runId || session.activeRunId !== runId || session.runSignal().aborted) {
                    return { ok: false, error: 'the target run is no longer accepting input' };
                }
                signal = buildSignal({ operation: 'steer', runId, requestId: body.request_id, content: body.content });
            } else signal = buildSignal({ operation: body.operation, runId });
        } catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
        const sent = connection.sendSignal(signal);
        if (sent.ok && body.operation === 'cancel' && runId) session.cancelRunTools(runId);
        return sent.ok ? { ok: true } : { ok: false, error: sent.error ?? 'the signal was not sent' };
    }

    /** Apply a worker action requested by the panel. */
    async function workerAction(
        session: Session,
        message: Extract<PanelMessage, { type: 'worker' }>,
    ): Promise<{ ok: boolean; error?: string | undefined; [field: string]: unknown }> {
        // Spread into a fresh literal: the supervisor's named result types are
        // what the panel receives verbatim, and this is the point where they
        // become an opaque `result` field on the wire.
        const action = message.action;
        switch (action) {
            case 'start':
                return { ...(await supervisor.start(session, message.spec)) };
            case 'stop':
                return { ...(await supervisor.stop(session)) };
            case 'restart':
                return { ...(await supervisor.restart(session, message.spec)) };
            case 'force-kill':
                return { ...(await supervisor.forceKill(session, message.lifecycle_id)) };
            default: return { ok: false, error: `unknown worker action "${action}"` };
        }
    }

    // ---------------------------------------------------------------------
    // REST
    // ---------------------------------------------------------------------

    const routes: Record<string, RouteHandler> = {
        ...configurationRoutes(configurations, supervisor),
        ...skillRoutes(new SkillStore(config.dataDir)),
        'POST /api/configurations/computer-use': async ({ req, res }) => {
            const body = await readJsonBody(req, 4096);
            if (!body || typeof body !== 'object' || Array.isArray(body)) throw configError('Expected a profile pair or session');
            if ('session' in body) {
                if (typeof body.session !== 'string') throw configError('Expected a session ID');
                const session = requireSession(res, body.session);
                if (session) sendJson(res, 200, snapshotCheck(config, session.id).check);
                return;
            }
            const selected = selection(body);
            if (!selected) throw configError('Select both configurations');
            sendJson(res, 200, profileCheck(configurations, selected));
        },
        'PUT /api/sessions/:id/computer-use': async ({ req, res, params }) => {
            const body = await readJsonBody(req, 4096);
            const session = requireSession(res, params.id as string);
            if (!session) return;
            if (!body || typeof body !== 'object' || !('computerUse' in body)) throw configError('Expected a computerUse grant');
            const grant = requestedGrant(config.computerUse, body.computerUse);
            if (!('revision' in body) || body.revision !== session.computerUseRevision) {
                sendError(res, 409, 'stale_revision', 'Desktop access changed. Reopen Computer Use and try again.');
                return;
            }
            if (supervisor.isRunning(session) || session.connected || session.process?.windowsJob || supervisor.hasChildJobs?.(session)) {
                sendError(res, 409, 'session_busy', 'Stop and disconnect the worker before changing desktop access.');
                return;
            }
            const { check, dispatchPending } = snapshotCheck(config, session.id);
            if (dispatchPending) {
                sendError(res, 409, 'session_busy', 'The previous managed launch is still unconfirmed.');
                return;
            }
            if (grant) requireProfile(check, grant);
            saveAccess(session, grant);
            broadcastSession(session);
            sendJson(res, 200, { session: describeForPanel(session) } satisfies SessionResponse);
        },
        'POST /api/sessions/:id/configurations': async ({ req, res, params }) => {
            const session = requireSession(res, params.id as string);
            if (!session) return;
            const body = await readJsonBody(req, 4096);
            if (registry.get(session.id) !== session) {
                sendError(res, 404, 'unknown_session', 'Session no longer exists');
                return;
            }
            // Recheck after awaiting the body; another request may have started it.
            if (supervisor.isRunning(session) || session.connected) {
                sendError(res, 409, 'session_busy', 'Stop and disconnect the worker before applying configuration');
                return;
            }
            const selected = selection(body);
            if (!selected) {
                sendError(res, 400, 'invalid_configuration', 'Select both configurations');
                return;
            }
            const grant = config.computerUse.enabled && config.computerUse.authorization === 'session' ? session.computerUse : undefined;
            snapshotConfigs(configurations, session.id, selected, true, { check: checkBeforeSave(config, grant) });
            session.computerUseRevision = randomUUID();
            session.spec = { ...session.spec, ...selected };
            persist({ immediate: true });
            broadcastSession(session);
            sendJson(res, 200, { session: describeForPanel(session) } satisfies SessionResponse);
        },
        'POST /api/sessions/:id/subagent-policy': async ({ req, res, params }) => {
            const session = requireSession(res, params.id as string, true);
            if (!session) return;
            const body = await readJsonBody(req, 4096) as { policy?: unknown };
            if (registry.get(session.id) !== session || session.kind !== 'headless' || !subagents) {
                sendError(res, 400, 'invalid_policy', 'policy endpoint requires a live headless session');
                return;
            }
            subagents.setPolicy(session, body.policy);
            sendJson(res, 200, { session: describeForPanel(session) } satisfies SessionResponse);
        },
        'GET /api/subagents/recovery': ({ res }) => {
            sendJson(res, 200, subagents?.recoveryStatus() ?? { blocked: false, reason: null });
        },
        'GET /api/sessions/:id/recovery': ({ res, params }) => {
            const session = requireSession(res, params.id as string, true);
            if (!session) return;
            if (session.kind !== 'headless' || !subagents) {
                sendError(res, 400, 'invalid_recovery', 'recovery requires a headless session');
                return;
            }
            try { sendJson(res, 200, subagents.recoveryState(session)); }
            catch { sendError(res, 409, 'recovery_unavailable', 'ownership metadata requires manual inspection'); }
        },
        'POST /api/sessions/:id/recover': async ({ req, res, params }) => {
            const session = requireSession(res, params.id as string, true);
            if (!session) return;
            const body = await readJsonBody(req, 4096) as { action?: unknown; lifecycle_id?: unknown };
            if (!body || typeof body !== 'object' || Array.isArray(body)
                || registry.get(session.id) !== session || session.kind !== 'headless' || !subagents) {
                sendError(res, 400, 'invalid_recovery', 'recovery requires a headless session');
                return;
            }
            try {
                const result = await subagents.recover(session, body.action, body.lifecycle_id);
                sendJson(res, result.ok ? 200 : 409, { ...result, session: describeForPanel(session) } satisfies RecoveryResponse);
            } catch (error) {
                sendError(res, 409, 'recovery_conflict', error instanceof Error ? error.message : 'recovery failed');
            }
        },
        'GET /api/sessions': ({ res }) => {
            sendJson(res, 200, {
                sessions: listedSessions(),
            } satisfies SessionListResponse);
        },

        'POST /api/sessions': async ({ req, res }) => {
            const parsed = await readJsonBody(req, config.limits.maxMessageBytes) as
                { session?: unknown; spec?: unknown; computerUse?: unknown };
            const id = parsed.session;
            if (!isValidSessionId(id) || isSubagentId(id)) {
                sendError(res, 400, 'invalid_session', 'session id must be 1-128 [A-Za-z0-9_-]');
                return;
            }
            if (registry.get(id)) {
                sendError(res, 409, 'session_exists', `session "${id}" already exists`);
                return;
            }
            const rawSpec = (parsed.spec ?? {}) as SessionSpec;
            const specError = checkSpec(rawSpec);
            if (specError) {
                sendError(res, 400, 'invalid_session', specError);
                return;
            }
            try {
                const session = createOrdinary(id, rawSpec, parsed.computerUse);
                sendJson(res, 201, { session: describeForPanel(session) } satisfies SessionResponse);
            } catch (error) {
                if (error instanceof Error && 'status' in error && error.status === 500) throw error;
                sendError(res, 400, 'invalid_session',
                    error instanceof Error ? error.message : String(error));
            }
        },

        'GET /api/sessions/:id': ({ res, params }) => {
            const session = requireSession(res, params.id as string, true);
            if (!session) return;
            sendJson(res, 200, { session: describeForPanel(session) } satisfies SessionResponse);
        },

        'DELETE /api/sessions/:id': async ({ res, params }) => {
            const session = requireSession(res, params.id as string);
            if (!session) return;
            try {
                await removeSession(session);
            } catch (error) {
                if (error instanceof SessionBusyError) sendError(res, 409, 'session_busy', error.message);
                else sendError(res, 500, 'session_delete_failed', error instanceof Error ? error.message : String(error));
                return;
            }
            sendJson(res, 200, { removed: session.id } satisfies RemovedResponse);
        },

        'POST /api/sessions/:id/start': async ({ req, res, params }) => {
            const session = requireSession(res, params.id as string);
            if (!session) return;
            const parsed = await readJsonBody(req, config.limits.maxMessageBytes) as { spec?: unknown };
            const result = await supervisor.start(session, parsed.spec);
            persist();
            broadcastSession(session);
            sendJson(res, result.ok ? 200 : 409, result satisfies SupervisorResult);
        },

        'POST /api/sessions/:id/stop': async ({ res, params }) => {
            const session = requireSession(res, params.id as string);
            if (!session) return;
            const result = await supervisor.stop(session);
            persist();
            broadcastSession(session);
            sendJson(res, 200, result);
        },

        'POST /api/sessions/:id/restart': async ({ req, res, params }) => {
            const session = requireSession(res, params.id as string);
            if (!session) return;
            const parsed = await readJsonBody(req, config.limits.maxMessageBytes) as { spec?: unknown };
            const result = await supervisor.restart(session, parsed.spec);
            persist();
            broadcastSession(session);
            sendJson(res, result.ok ? 200 : 409, result satisfies SupervisorResult);
        },

        'POST /api/sessions/:id/force-kill': async ({ req, res, params }) => {
            const session = requireSession(res, params.id as string);
            if (!session) return;
            const body = await readJsonBody(req, 4096);
            const result = await supervisor.forceKill(session, body && typeof body === 'object' && 'lifecycle_id' in body
                ? body.lifecycle_id : undefined);
            if ('code' in result && result.code) {
                sendError(res, result.code === 'stale_lifecycle' ? 409 : 400, result.code, result.error);
                return;
            }
            persist();
            broadcastSession(session);
            sendJson(res, 200, result satisfies SupervisorResult);
        },

        'GET /api/sessions/:id/events': ({ res, url, params }) => {
            const session = requireSession(res, params.id as string);
            if (!session) return;
            const since = Number.parseInt(url.searchParams.get('since') ?? '0', 10) || 0;
            const limit = Number.parseInt(url.searchParams.get('limit') ?? '0', 10) || 0;
            sendJson(res, 200, {
                session: session.id,
                since,
                latest: transcripts.get(session.id).sequence,
                events: transcripts.get(session.id).since(since, limit),
            });
        },

        'GET /api/sessions/:id/logs': ({ res, url, params }) => {
            const session = requireSession(res, params.id as string);
            if (!session) return;
            const limit = Math.min(
                Number.parseInt(url.searchParams.get('limit') ?? String(LOG_TAIL_DEFAULT), 10)
                    || LOG_TAIL_DEFAULT,
                LOG_TAIL_MAX);
            sendJson(res, 200, {
                session: session.id,
                lines: supervisor.logs(session, { limit }),
                dropped: session.process?.logs?.dropped ?? 0,
                log_path: session.process?.logPath ?? null,
            } satisfies LogsResponse);
        },

        'POST /api/sessions/:id/answer': async ({ req, res, params }) => {
            const session = requireSession(res, params.id as string);
            if (!session) return;
            const abort = new AbortController();
            const close = (): void => { if (!res.writableEnded) abort.abort(); };
            res.once('close', close);
            try {
                const query = await readJsonBody(req, 4096);
                if (!answerQuery(query)) {
                    sendError(res, 400, 'invalid_arguments',
                        'answer requires a complete source including fingerprint, part and offset');
                    return;
                }
                const page = await readAnswer(session, query, abort.signal);
                sendJson(res, 200, page);
            } catch (error) {
                if (!abort.signal.aborted) sendError(res, 409, 'answer_unavailable',
                    error instanceof Error ? error.message : 'answer unavailable');
            } finally { res.off('close', close); }
        },
        'GET /api/sessions/:id/snapshot': async ({ res, params }) => {
            const session = requireSession(res, params.id as string);
            if (!session) return;
            sendJson(res, 200, await readSnapshot(session));
        },
    };

    // ---------------------------------------------------------------------
    // Panel WebSocket
    // ---------------------------------------------------------------------

    /** Handle one panel message. */
    async function handleMessage(client: PanelClient, raw: RawData): Promise<void> {
        // The envelope check is shared with the panel (`shared/guards.ts`): the
        // same code decides what a valid frame is at both ends, so a message the
        // hub refuses is one the panel never meant to send.
        const check = checkEnvelope(raw.toString());
        if (check.kind === 'rejected') {
            send(client, { type: 'error', error: check.code, message: check.detail });
            return;
        }
        if (check.kind === 'unknown_type') {
            // Forward compatibility: a newer panel may send a type this hub does
            // not know, and being ignored is the documented outcome.
            log.debug(`ignoring unknown panel message type "${check.type}"`);
            return;
        }
        const message = check.message;
        const type = message.type;
        const sessionId = 'session' in message ? message.session : undefined;
        const session = typeof sessionId === 'string' ? registry.get(sessionId) ?? null : null;

        const needsSession = !(SESSIONLESS_MESSAGE_TYPES as readonly string[]).includes(type);
        if (needsSession && !session) {
            send(client, {
                type: 'error',
                error: 'unknown_session',
                message: `unknown session "${String(sessionId)}"`,
                request: message,
            });
            return;
        }
        // The session is present for every type past this point; the branch
        // above returns for the types where it may be absent.
        const target = session as Session;
        if (target?.kind === 'headless' && !['confirmation', 'subagent_policy', 'unsubscribe'].includes(type)) {
            send(client, { type: 'error', error: 'headless_restricted',
                message: 'headless workers have no direct panel conversation/control interface', request: message });
            return;
        }

        switch (message.type) {
            case 'ping':
                send(client, { type: 'pong', at: new Date().toISOString() });
                return;
            case 'list_sessions':
                send(client, { type: 'sessions', sessions: listedSessions() });
                return;
            case 'subscribe': {
                if (message.paged === true) {
                    await replaySubscription(client, target, Number(message.since) || 0,
                        typeof message.request_id === 'string' ? message.request_id : undefined,
                        message.replace === true);
                    return;
                }
                client.replays.delete(target.id);
                client.subscriptions.add(target.id);
                send(client, {
                    type: 'subscribed',
                    plan: plans.read(target.id),
                    questions: questions.list(target.id),
                    session: describeForPanel(target),
                    // The transcript measures envelopes rather than describing
                    // them, so its element type is the narrower one.
                    transcript: asEnvelopes(transcripts.get(target.id).since(Number(message.since) || 0)),
                    logs: displayLogs(target, LOG_TAIL_DEFAULT),
                    latest: transcripts.get(target.id).sequence,
                    // Echoed so a client can tell "nothing new" apart from "your
                    // cursor predates a restart, and this hub's sequence started
                    // over". Without it the second case looks exactly like the
                    // first and the transcript just appears empty.
                    transcript_epoch: meta().transcript_epoch,
                });
                return;
            }
            case 'unsubscribe':
                client.replays.delete(message.session);
                client.subscriptions.delete(message.session);
                return;
            case 'create_session': {
                const created = message.session;
                if (!isValidSessionId(created) || isSubagentId(created)) {
                    send(client, {
                        type: 'error', error: 'invalid_session',
                        message: 'session id must be 1-128 [A-Za-z0-9_-]', request: message,
                    });
                    return;
                }
                if (registry.get(created)) {
                    send(client, {
                        type: 'error', error: 'session_exists',
                        message: `session "${created}" already exists`, request: message,
                    });
                    return;
                }
                const specError = checkSpec(message.spec);
                if (specError) {
                    send(client, {
                        type: 'error', error: 'invalid_session',
                        message: specError, request: message,
                    });
                    return;
                }
                try {
                    const fresh = createOrdinary(created, message.spec ?? {}, message.computerUse);
                    send(client, { type: 'created', session: describeForPanel(fresh) });
                } catch (error) {
                    send(client, { type: 'error', error: 'invalid_session', request: message,
                        message: error instanceof Error ? error.message : String(error) });
                    return;
                }
                return;
            }
            case 'delete_session': {
                try {
                    await removeSession(target);
                } catch (error) {
                    send(client, {
                        type: 'error', error: error instanceof SessionBusyError ? 'session_busy' : 'session_delete_failed',
                        message: error instanceof Error ? error.message : String(error),
                        request: message,
                    });
                    return;
                }
                client.subscriptions.delete(target.id);
                return;
            }
            case 'worker': {
                const result = await workerAction(target, message);
                persist();
                broadcastSession(target);
                if (result.ok) {
                    send(client, {
                        type: 'accepted',
                        action: message.action,
                        session: target.id,
                        result: result as never,
                    });
                } else {
                    send(client, {
                        type: 'error',
                        error: 'worker_action_failed',
                        message: result.error ?? '',
                        action: message.action,
                        session: target.id,
                        result: result as never,
                    });
                }
                return;
            }
            case 'input': {
                const result = sendInput(target, message);
                if (!result.ok) {
                    send(client, {
                        type: 'error', error: 'input_not_sent',
                        message: result.error, request: message,
                    });
                    return;
                }
                send(client, {
                    type: 'accepted', action: 'input', session: target.id,
                    request_id: result.request_id,
                });
                return;
            }
            case 'history': {
                const result = sendHistory(target, message);
                if (!result.ok) {
                    send(client, { type: 'error', error: 'input_not_sent',
                        message: result.error, request: message });
                    return;
                }
                send(client, { type: 'accepted', action: 'history', session: target.id,
                    request_id: result.request_id });
                return;
            }
            case 'signal': {
                const result = sendSignal(target, message);
                if (!result.ok) {
                    send(client, {
                        type: 'error', error: 'signal_not_sent',
                        message: result.error, request: message,
                    });
                    return;
                }
                send(client, {
                    type: 'accepted', action: 'signal',
                    operation: message.operation, session: target.id,
                    ...(message.operation === 'steer' ? { request_id: message.request_id } : {}),
                });
                return;
            }
            case 'subagent_policy': {
                if (!subagents || target.kind !== 'headless') {
                    send(client, { type: 'error', error: 'invalid_policy', message: 'headless session required' });
                    return;
                }
                subagents.setPolicy(target, message.policy);
                send(client, { type: 'accepted', action: 'subagent_policy', session: target.id });
                return;
            }
            case 'confirmation': {
                const prompt = target.prompts.get(message.confirmation_id);
                if (!prompt) {
                    send(client, {
                        type: 'error', error: 'unknown_confirmation',
                        message: 'that confirmation is no longer open', request: message,
                    });
                    return;
                }
                const result = prompt.decide(message.decision, message.reason ?? 'operator decision');
                if (result.ok) {
                    send(client, {
                        type: 'accepted',
                        action: 'confirmation',
                        session: target.id,
                        confirmation_id: message.confirmation_id,
                        ...(typeof message.request_id === 'string' ? { request_id: message.request_id } : {}),
                    });
                } else {
                    send(client, {
                        type: 'error',
                        error: 'confirmation_rejected',
                        request: message,
                        message: result.error ?? '',
                        action: 'confirmation',
                        session: target.id,
                        confirmation_id: message.confirmation_id,
                    });
                }
                return;
            }
            case 'question_answer': {
                const answer = message.answer;
                if (!answer || typeof answer !== 'object' || typeof message.question_id !== 'string') {
                    send(client, { type: 'error', error: 'invalid_answer',
                        message: 'question_answer requires question_id and an answer object',
                        request: message, action: 'question_answer', session: target.id });
                    return;
                }
                const result = questions.answer(target.id, message.question_id, answer);
                if (result.ok) {
                    send(client, { type: 'accepted', action: 'question_answer',
                        session: target.id, question_id: message.question_id });
                } else {
                    send(client, { type: 'error', error: result.code,
                        message: result.message, request: message,
                        action: 'question_answer', session: target.id,
                        question_id: message.question_id });
                }
                return;
            }
            case 'logs': {
                const limit = Math.min(Number(message.limit) || LOG_TAIL_DEFAULT, LOG_TAIL_MAX);
                send(client, {
                    type: 'logs',
                    session: target.id,
                    lines: displayLogs(target, limit),
                    dropped: target.process?.logs?.dropped ?? 0,
                });
                return;
            }
            case 'status_snapshot': {
                send(client, {
                    type: 'snapshot',
                    session: describeForPanel(target),
                    transcript: asEnvelopes(transcripts.get(target.id).since(Number(message.since) || 0)),
                });
                return;
            }
            default:
                log.debug(`panel: ignoring unknown message type ${JSON.stringify(type)}`);
        }
    }

    function accept(ws: WebSocket, req: Parameters<UpgradeHandler['handle']>[0]['req']): void {
        const client: PanelClient = {
            ws,
            subscriptions: new Set(),
            replays: new Map(),
            openedAt: new Date().toISOString(),
            remote: req.socket.remoteAddress ?? undefined,
        };
        clients.add(client);
        ws.on('message', (data: RawData, isBinary: boolean) => {
            if (isBinary) {
                send(client, {
                    type: 'error', error: 'binary_not_supported',
                    message: 'panel messages must be text JSON',
                });
                return;
            }
            // A rejected handler must not escape: the hub treats an unhandled
            // rejection as fatal, and a message it cannot answer is still far
            // better than a hub that stops serving every other session.
            handleMessage(client, data).catch((error: Error) => {
                log.error(`panel message failed: ${error.message}`, error);
                send(client, {
                    type: 'error', error: 'internal_error',
                    message: 'the hub failed to process that message',
                });
            });
        });
        ws.on('close', () => {
            client.replays.clear();
            clients.delete(client);
        });
        ws.on('error', (error: Error) => log.debug(`panel socket error: ${error.message}`));
        send(client, {
            type: 'welcome',
            hub: meta(),
            sessions: listedSessions(),
            subscriptions: [],
        });
    }

    const upgrade: UpgradeHandler = {
        match(req, url) {
            if (req.method !== 'GET' || url.pathname !== '/panel/ws') return null;
            return {};
        },
        handle({ req, socket, head, url }: UpgradeContext) {
            if (!authorizePanel(config, req, url).ok) {
                log.warn('rejected panel upgrade: bad token');
                socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n'
                    + 'Content-Length: 0\r\n\r\n');
                socket.destroy();
                return;
            }
            // Cross-site WebSocket hijacking: a browser sends Origin on an
            // upgrade, and a page the operator visits must not be able to drive
            // the hub just because it can reach loopback.
            //
            // A *missing* Origin is not the same as a wrong one, and it is
            // deliberately allowed: every browser sends one, so its absence
            // means a non-browser client — `wscat`, a script, another tool —
            // which must already hold the panel token and can reach the HTTP
            // API directly anyway. Rejecting it would break the "or any operator
            // tool" half of this protocol to defend against a caller that has
            // already been let in. A sandboxed frame is the case worth naming,
            // and it sends the literal `null`, which fails the comparison below.
            const origin = req.headers.origin;
            if (typeof origin === 'string' && origin.length > 0) {
                let originHost: string | null = null;
                try {
                    originHost = new URL(origin).host;
                } catch {
                    originHost = null;
                }
                if (originHost !== req.headers.host) {
                    log.warn(`rejected panel upgrade from origin ${origin}`);
                    socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n'
                        + 'Content-Length: 0\r\n\r\n');
                    socket.destroy();
                    return;
                }
            }
            wss.handleUpgrade(req, socket, head, (ws) => accept(ws, req));
        },
    };

    return {
        version: PANEL_VERSION,
        hooks,
        upgrade,
        routes,
        broadcast,
        broadcastSession,
        broadcastPlan: (session) => broadcastToSession(session, { type: 'plan', session, plan: plans.read(session) }),
        broadcastQuestions,
        clientCount: () => clients.size,
        close() {
            // Pending questions cannot survive the process: settle them now so a
            // waiting worker gets an explicit withdrawal instead of a silent hang.
            questions.cancelAll('hub_shutdown');
            for (const client of clients) {
                try {
                    client.ws.close(1001, 'hub shutting down');
                } catch {
                    client.ws.terminate();
                }
            }
            clients.clear();
            wss.close();
        },
    };
}

/** Constant-time comparison re-exported for panel tests. */
export { safeEqual, presentedToken };

/** Capability names this module's behaviour implements. */
export type { Capability };
