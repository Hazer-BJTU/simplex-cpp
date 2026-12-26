import type { SkillRecovery } from '../app/skillInput.ts';
/**
 * @file the panel's client: it owns the transport and feeds the store.
 *
 * This is the module that knows a socket exists. The store does not, the
 * components do not, and that is the point — the previous panel spread this
 * wiring across `app.js`, `api.js` and `state.js`, which is why a rule like
 * "`subscribed` replaces the transcript" could hide in one file while the
 * cursor that made it wrong was set in another.
 *
 * Everything a command can return is deliberately narrow. `sendInput` reports
 * whether the frame left the machine, never whether the worker acted on it: the
 * request's real state arrives later as a `request` message, and the panel's
 * job is to keep saying `sent` until it does.
 */
import type {
    ContentPart,
    HistoryInputCursor,
    HubMessage,
    PayloadOptions,
    SessionId,
    SessionSpec,
    ComputerUseGrant,
    SessionResponse,
} from '../../../ui/index.ts';
import type { PanelStoreApi } from '../state/store.ts';
import { panelStore } from '../state/store.ts';
import { profile } from './profile.ts';
import { createConfirmationDecisions, type ConfirmationDecisions } from './confirmationDecisions.ts';
import { ApiError, createRest, type RestClient, type WorkerAction } from './rest.ts';
import { createPanelSocket, type PanelSocket } from './socket.ts';
import { createTokenStore, type HistoryLike, type KeyValueStorage, type LocationLike, type TokenStore } from './token.ts';
import { parseHistoryPage, sameInputCursor } from '../state/history.ts';
import { parseCompactResult } from '../state/compact.ts';

/** Query parameter carrying the selected session, so a view can be linked to. */
export const SESSION_PARAM = 'session';

/** Everything `createPanelClient` reads. */
export interface PanelClientOptions {
    store?: PanelStoreApi;
    location?: LocationLike | null;
    history?: HistoryLike | null;
    storage?: KeyValueStorage;
    fetchImpl?: typeof fetch;
    WebSocketImpl?: typeof WebSocket;
}

/** The panel's connection to one hub. */
export interface PanelClient {
    readonly confirmations: ConfirmationDecisions;
    readonly tokens: TokenStore;
    readonly rest: RestClient;
    readonly store: PanelStoreApi;
    /** Read the URL, fetch metadata, and connect. */
    start(): Promise<void>;
    stop(): void;
    /** Select a session: subscribe to it, unsubscribe from the previous one. */
    select(sessionId: SessionId | null): void;
    /** Ask for a session's transcript and live events. */
    subscribe(sessionId: SessionId, since?: number): void;
    /** Ask the hub to re-send a session's whole transcript, replacing what is held. */
    reloadTranscript(sessionId: SessionId): void;
    /** Refresh the worker-backed display history. */
    reloadHistory(sessionId: SessionId): boolean;
    /** Recover the conversation from both the hub and the connected worker. */
    refreshConversation(sessionId: SessionId): void;
    refreshSessions(): void;
    /**
     * Submit one execution using current session selections and a shared admission guard.
     *
     * `options.confirmation.mode` is carried on every payload rather than held
     * on the hub, because it is the panel's setting: the worker freezes the
     * policy per run, so sending it each time is what keeps a change take
     * effect on the next run instead of the next restart. Current session
     * selections take precedence over caller-supplied options. Other categories
     * pass through. A false result creates no queued execution; transport
     * failures refund a message draft through the store.
     */
    sendInput(
        sessionId: SessionId,
        parts: readonly ContentPart[],
        operation?: string,
        options?: PayloadOptions,
        recovery?: SkillRecovery,
        display?: string,
        steerRunId?: string,
    ): boolean;
    /** Ask the hub for a session's captured worker output. */
    refreshLogs(sessionId: SessionId, limit?: number): boolean;
    /** Time a round trip to the hub; the result lands in `pingMs`. */
    ping(): boolean;
    /** Read the worker's persisted snapshot, and keep it only if still current. */
    loadSnapshot(sessionId: SessionId): Promise<void>;
    sendSignal(
        sessionId: SessionId,
        operation: 'status' | 'options' | 'cancel' | 'shutdown',
        runId?: string,
    ): boolean;
    sendConfirmation(
        sessionId: SessionId,
        confirmationId: string,
        decision: 'approved' | 'denied',
        reason?: string,
    ): boolean;
    /** Answer one pending ask_user question; false when the panel socket is closed. */
    answerQuestion(
        sessionId: SessionId,
        questionId: string,
        answer: { text?: string; option_index?: number },
    ): boolean;
    workerAction(sessionId: SessionId, ...args: [action: Exclude<WorkerAction, 'force-kill'>, spec?: SessionSpec]
        | [action: 'force-kill', lifecycleId: string]): Promise<void>;
    createSession(sessionId: SessionId, spec?: SessionSpec, computerUse?: ComputerUseGrant): Promise<boolean>;
    deleteSession(sessionId: SessionId): Promise<boolean>;
    /** Replace the panel token and reconnect with it. */
    setToken(value: string): Promise<void>;
}

/** A fresh request id. `crypto.randomUUID` needs a secure context. */
function newRequestId(): string {
    const random = globalThis.crypto?.randomUUID?.();
    if (random) return `panel-${random}`;
    return `panel-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** The session named in the URL, or null. */
function sessionFromUrl(location: LocationLike | null): SessionId | null {
    try {
        const value = location?.search
            ? new URLSearchParams(location.search).get(SESSION_PARAM)
            : null;
        return value ? value : null;
    } catch {
        return null;
    }
}

/**
 * Rewrite the address bar so the current view can be linked to (defect D26:
 * the old panel read `?session=` and never wrote it, so a reload lost it).
 */
function writeSessionToUrl(
    sessionId: SessionId | null,
    location: LocationLike | null,
    history: HistoryLike | null,
): void {
    try {
        if (!location || !history) return;
        const url = new URL(location.href);
        const current = url.searchParams.get(SESSION_PARAM);
        if (sessionId === null && current === null) return;
        if (sessionId !== null && current === sessionId) return;
        if (sessionId === null) url.searchParams.delete(SESSION_PARAM);
        else url.searchParams.set(SESSION_PARAM, sessionId);
        history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
    } catch {
        // A failed rewrite costs a link, never the session.
    }
}

export function createPanelClient(options: PanelClientOptions = {}): PanelClient {
    const store = options.store ?? panelStore;
    const loc = options.location ?? (globalThis.location as LocationLike | undefined) ?? null;
    const hist = options.history ?? (globalThis.history as HistoryLike | undefined) ?? null;
    const tokens = createTokenStore({
        location: loc,
        history: hist,
        ...(options.storage ? { storage: options.storage } : {}),
    });

    const restOptions = {
        token: () => tokens.get(),
        onUnauthorized: () => {
            tokens.clear();
            store.getState().setAuthRequired(true);
        },
    } as const;
    const rest = createRest(options.fetchImpl
        ? { ...restOptions, fetchImpl: options.fetchImpl }
        : restOptions);

    // These track requests in flight on the current panel connection, not
    // durable worker capabilities. A lost socket invalidates both assumptions.
    const optionsRequested = new Map<SessionId, string>();
    const subscriptionRequests = new Map<SessionId, string>();
    // Legacy replies have no request ID. Keep one outstanding request per
    // session and one superseding request; never guess which overlapping reply
    // belongs to a zero-cursor recovery. Cancelled requests stay until consumed.
    type LegacySubscription = { cursor: number; generation: number; cancelled: boolean };
    const legacySubscriptions = new Map<SessionId, LegacySubscription>();
    const queuedLegacySubscriptions = new Map<SessionId, LegacySubscription>();
    const pendingAnswers = new Map<string, SessionId>();
    function invalidateAnswers(session: SessionId): void {
        store.getState().invalidateQuestionSnapshot(session);
        for (const [id, owner] of pendingAnswers) {
            if (owner !== session) continue;
            pendingAnswers.delete(id);
            store.getState().noteQuestionFailure(id,
                'Answer delivery is unknown. Retry if the question is still pending.');
        }
    }
    const socket: PanelSocket = createPanelSocket({
        location: loc,
        token: () => tokens.get(),
        onState: (status) => {
            if (status.state !== 'open') {
                for (const id of store.getState().questionSnapshots) invalidateAnswers(id);
                for (const sessionId of store.getState().pendingExecutions.keys()) {
                    store.getState().setPendingExecution(sessionId, null);
                }
                optionsRequested.clear();
                subscriptionRequests.clear();
                legacySubscriptions.clear();
                queuedLegacySubscriptions.clear();
                for (const [sessionId, view] of store.getState().views) {
                    if (view.cancelPending) store.getState().setCancelPending(sessionId, false);
                }
            }
            store.getState().setConnection(status);
        },
        onEvent: (event) => {
            if (event.kind === 'ignored') store.getState().noteIgnoredFrame();
            else if (event.kind === 'refused') store.getState().noteRefusal(event.code, event.detail);
            else handleMessage(event.message);
        },
        ...(options.WebSocketImpl ? { WebSocketImpl: options.WebSocketImpl } : {}),
    });

    const confirmations = createConfirmationDecisions({
        panel: store,
        send: (prompt, decision, reason, requestId) => socket.send({
            type: 'confirmation', session: prompt.session_id,
            confirmation_id: prompt.confirmation_id, request_id: requestId, decision,
            ...(reason ? { reason } : {}),
        }),
        snapshot: async (id, signal) => (await rest.request<SessionResponse>('GET',
            `/api/sessions/${encodeURIComponent(id)}`, { signal })).session,
    });

    /**
     * The cursor to replay from.
     *
     * A hub that does not advertise `transcript-replay` has never promised that
     * `since` means anything, so the panel asks for everything rather than
     * trusting a number that hub may not honour.
     */
    function cursorFor(sessionId: SessionId): number {
        if (!store.getState().hasCapability('transcript-replay')) return 0;
        if (store.getState().views.get(sessionId)?.replayRequired) return 0;
        return store.getState().lastSeq(sessionId);
    }

    function subscribe(sessionId: SessionId, since?: number, replace = false): boolean {
        if (store.getState().sessions.get(sessionId)?.kind === 'headless') return false;
        invalidateAnswers(sessionId);
        const cursor = since ?? cursorFor(sessionId);
        if (store.getState().hasCapability('transcript-pages')) {
            const requestId = newRequestId();
            subscriptionRequests.set(sessionId, requestId);
            subscribedSessions.delete(sessionId);
            return socket.send({ type: 'subscribe', session: sessionId, since: cursor,
                paged: true, replace: replace || store.getState().views.get(sessionId)?.replayRequired === true,
                request_id: requestId });
        }
        const pending = legacySubscriptions.get(sessionId);
        const request = { cursor,
            generation: store.getState().views.get(sessionId)?.replayGeneration ?? 0,
            cancelled: false };
        subscribedSessions.delete(sessionId);
        if (pending) {
            pending.cancelled = true;
            queuedLegacySubscriptions.set(sessionId, request);
            return true;
        }
        return sendLegacySubscription(sessionId, request);
    }

    function sendLegacySubscription(sessionId: SessionId, request: LegacySubscription): boolean {
        const generation = store.getState().views.get(sessionId)?.replayGeneration ?? 0;
        if (request.generation !== generation) {
            request = { cursor: cursorFor(sessionId), generation, cancelled: false };
        }
        legacySubscriptions.set(sessionId, request);
        if (socket.send({ type: 'subscribe', session: sessionId, since: request.cursor })) return true;
        legacySubscriptions.delete(sessionId);
        return false;
    }

    function cancelLegacySubscription(sessionId: SessionId): void {
        const pending = legacySubscriptions.get(sessionId);
        if (pending) pending.cancelled = true;
        queuedLegacySubscriptions.delete(sessionId);
    }

    function flushLegacySubscription(sessionId: SessionId): void {
        const queued = queuedLegacySubscriptions.get(sessionId);
        queuedLegacySubscriptions.delete(sessionId);
        if (queued) sendLegacySubscription(sessionId, queued);
    }

    const historyRequests = new Map<SessionId, {
        id: string; start: number; step: number;
        userCursor?: HistoryInputCursor;
        revision: number | null; retries: number;
    }>();
    const subscribedSessions = new Set<SessionId>();
    // Capabilities stay fixed for a worker lifetime. Do not poll on every run.
    function requestModelOptions(sessionId: SessionId, force = false): void {
        const state = store.getState();
        const session = state.sessions.get(sessionId);
        const worker = session?.identity.worker_id;
        if (session?.kind === 'headless') return;
        if (!session?.connected || !worker || !subscribedSessions.has(sessionId)) return;
        const cached = state.views.get(sessionId)?.modelCatalog;
        if (!force && (optionsRequested.get(sessionId) === worker || cached?.worker_id === worker)) return;
        if (socket.send({ type: 'signal', session: sessionId, operation: 'options' })) {
            optionsRequested.set(sessionId, worker);
        }
    }
    /** A new event connection can miss events even when its worker ID is unchanged. */
    const historyNeedsRecovery = new Set<SessionId>();

    function failHistory(sessionId: SessionId, detail: string): void {
        historyRequests.delete(sessionId);
        store.getState().endHistory(sessionId);
        store.getState().setNotice('error', 'history_protocol', detail);
    }

    /** Discard a stale cursor and retry within the same bounded revision budget. */
    function restartHistory(sessionId: SessionId, retries: number): void {
        if (retries >= 3) {
            failHistory(sessionId,
                'Conversation changed during history loading; refresh after the run settles.');
            return;
        }
        if (!requestHistory(sessionId, 0, 0, null, retries + 1)) {
            failHistory(sessionId, 'Could not restart conversation history loading.');
        }
    }

    /** Use the hub's current-worker capability snapshot, not bounded replay. */
    function workerSupportsHistory(sessionId: SessionId): boolean {
        const state = store.getState();
        const session = state.sessions.get(sessionId);
        return Boolean(session?.connected
            && session.worker_capabilities?.includes('session-history'));
    }

    function requestHistory(sessionId: SessionId, start = 0, step = 0,
        revision: number | null = null, retries = 0, userCursor?: HistoryInputCursor): boolean {
        if (!store.getState().hasCapability('session-history')
            || !subscribedSessions.has(sessionId)
            || !workerSupportsHistory(sessionId)) return false;
        const requestId = newRequestId();
        const steering = store.getState().sessions.get(sessionId)?.worker_capabilities?.includes('steer');
        const sent = socket.send({ type: 'history', session: sessionId,
            request_id: requestId, start, step, limit: 10,
            ...(steering && { user_cursor: userCursor ?? { part: 0, offset: 0 } }) });
        if (sent) {
            historyRequests.set(sessionId, {
                id: requestId, start, step, revision, retries, ...(userCursor && { userCursor }),
            });
            if (start === 0 && step === 0 && !userCursor) store.getState().beginHistory(sessionId);
        }
        return sent;
    }

    /** When the outstanding heartbeat was sent, so its reply can be timed. */
    let pendingPing = 0;

    /** Settle only the matching request, or abandon it when its channel is lost.
     * Hub receipt is not worker admission. Retained outbox entries are display
     * history and must not lock a new connection or a replacement worker.
     */
    function reconcileExecutions(): void {
        const state = store.getState();
        for (const [id, pending] of state.pendingExecutions) {
            const session = state.sessions.get(id);
            const view = state.views.get(id);
            const outbox = view?.items.find(item => item.kind === 'outbox'
                && item.requestId === pending.requestId);
            const record = view?.requests.get(pending.requestId);
            // Live lifecycle events can settle without an outbox. Accepted
            // replay batches settle from their original envelopes in the store,
            // even when later runs or retention hide evidence from this cache.
            const lifecycle = ['input_admitted', 'run_started', 'run_finished']
                .some(name => {
                    const event = view?.latestEvents[name];
                    return event?.request_id === pending.requestId
                        && event.worker_id === pending.workerId;
                });
            if (!session?.connected || session.identity.worker_id !== pending.workerId
                || (outbox?.kind === 'outbox' && outbox.state !== 'pending')
                || lifecycle || record?.state === 'rejected' || record?.state === 'unknown'
                || state.connection.state !== 'open') {
                store.getState().setPendingExecution(id, null);
            }
        }
    }

    function handleMessage(message: HubMessage): void {
        try {
            consumeMessage(message);
        } finally {
            reconcileExecutions();
        }
    }

    function consumeMessage(message: HubMessage): void {
        switch (message.type) {
            case 'welcome': {
                for (const sessionId of historyRequests.keys()) {
                    store.getState().endHistory(sessionId);
                }
                historyRequests.clear();
                optionsRequested.clear();
                subscriptionRequests.clear();
                subscribedSessions.clear();
                legacySubscriptions.clear();
                queuedLegacySubscriptions.clear();
                if (store.getState().selected) {
                    historyNeedsRecovery.add(store.getState().selected!);
                }
                store.getState().applyWelcome(message);
                // Subscribing after `applyWelcome` is what makes a restarted
                // hub replay from the start: the epoch reset happens there.
                const selected = store.getState().selected;
                if (selected) subscribe(selected);
                return;
            }
            case 'plan':
                if (subscribedSessions.has(message.session)) store.getState().setPlan(message.session, message.plan);
                return;
            case 'questions':
                if (!store.getState().questionSnapshots.has(message.session)) return;
                for (const [id, owner] of pendingAnswers) {
                    if (owner === message.session && !message.questions.some(q => q.question_id === id)) {
                        pendingAnswers.delete(id);
                    }
                }
                store.getState().setQuestions(message.session, message.questions);
                return;
            case 'subscribed': {
                const sessionId = message.session.session_id;
                if (message.request_id !== undefined
                    && subscriptionRequests.get(sessionId) !== message.request_id) return;
                let confirmedReplacement = false;
                if (message.request_id === undefined) {
                    const pending = legacySubscriptions.get(sessionId);
                    if (pending) {
                        legacySubscriptions.delete(sessionId);
                        if (pending.cancelled || pending.generation !==
                            (store.getState().views.get(sessionId)?.replayGeneration ?? 0)) {
                            flushLegacySubscription(sessionId);
                            // If still selected, start a fresh recovery when no
                            // superseding request was queued during eviction.
                            if (store.getState().selected === sessionId && !legacySubscriptions.has(sessionId)) {
                                subscribe(sessionId);
                            }
                            return;
                        }
                        confirmedReplacement = pending.cursor === 0;
                    } else if (store.getState().views.get(sessionId)?.replayRequired) {
                        return;
                    }
                }
                store.getState().setPlan(message.session.session_id,
                    message.plan ?? { markdown: '', revision: 0, updated_at: null }, true);
                store.getState().setQuestions(message.session.session_id, message.questions ?? []);
                const effects = store.getState().applySubscribed(message, confirmedReplacement);
                if (effects.resubscribe) {
                    subscribe(effects.resubscribe.session, effects.resubscribe.since);
                } else if (message.replay_more !== true) {
                    subscribedSessions.add(message.session.session_id);
                }
                if (!effects.resubscribe && message.replay_more !== true && message.session.connected) {
                    requestHistory(message.session.session_id);
                    requestModelOptions(message.session.session_id);
                }
                return;
            }
            case 'sessions':
                // A reply to `list_sessions`, racing with any REST refresh.
                // Merged, never destructive (defect D23).
                store.getState().upsertSessions(message.sessions);
                for (const session of message.sessions) requestModelOptions(session.session_id);
                return;
            case 'session':
                store.getState().upsertSession(message.session);
                requestModelOptions(message.session.session_id);
                if (store.getState().selected === message.session.session_id
                    && subscribedSessions.has(message.session.session_id)
                    && !historyRequests.has(message.session.session_id)
                    && (historyNeedsRecovery.has(message.session.session_id)
                        || store.getState().views.get(message.session.session_id)?.historyWorker
                            !== message.session.identity.worker_id)) {
                    requestHistory(message.session.session_id);
                }
                return;
            case 'created':
                store.getState().upsertSession(message.session);
                store.getState().setSelected(message.session.session_id);
                writeSessionToUrl(message.session.session_id, loc, hist);
                subscribe(message.session.session_id);
                return;
            case 'session_removed': {
                subscribedSessions.delete(message.session);
                subscriptionRequests.delete(message.session);
                cancelLegacySubscription(message.session);
                optionsRequested.delete(message.session);
                historyNeedsRecovery.delete(message.session);
                const wasSelected = store.getState().selected === message.session;
                store.getState().removeSession(message.session);
                if (wasSelected) writeSessionToUrl(null, loc, hist);
                return;
            }
            case 'event':
                const freshEvent = typeof message.envelope.hub_sequence !== 'number'
                    || message.envelope.hub_sequence > store.getState().lastSeq(message.session);
                // History pages are transient control replies and have no
                // retained hub sequence of their own.
                if (!['history', 'answer', 'answer_error'].includes(message.envelope.event)) {
                    profile('eventFold', () => store.getState().applyEvent(message));
                } else {
                    store.getState().noteTransientWorkerEvent(message.session, message.envelope);
                }
                if (message.envelope.event === 'ready') {
                    requestModelOptions(message.session);
                }
                if (message.envelope.event === 'options') {
                    optionsRequested.delete(message.session);
                }
                if (freshEvent && message.envelope.event === 'steer') {
                    // Receipts contain IDs only. Another panel may have supplied
                    // some or all of the user turn. Fetch its bounded projection.
                    const receipt = message.envelope.data as { status?: unknown; request_ids?: unknown } | null;
                    if (receipt?.status === 'committed' && Array.isArray(receipt.request_ids)) {
                        const items = store.getState().views.get(message.session)?.items ?? [];
                        const own = new Set(items.flatMap(item => item.kind === 'outbox'
                            && item.steer?.status === 'committed' && item.steer.worker === message.envelope.worker_id
                            && item.steer.run === message.envelope.run_id ? [item.requestId] : []));
                        if (receipt.request_ids.some(id => !own.has(id))) requestHistory(message.session);
                    }
                }
                if (freshEvent && message.envelope.event === 'input_rejected'
                    && (message.envelope.data as { code?: unknown } | null)?.code === 'invalid_options'
                    && message.envelope.worker_id === store.getState().sessions.get(message.session)?.identity.worker_id) {
                    requestModelOptions(message.session, true);
                }
                if (freshEvent && message.envelope.event === 'run_finished'
                    && Number((message.envelope.data as { omitted_display_events?: number })?.omitted_display_events) > 0) {
                    store.getState().note(message.session, 'Display events were omitted during transport congestion; refreshing worker history.', 'warn');
                    requestHistory(message.session);
                }
                if (message.envelope.event === 'compact_finished') {
                    const result = parseCompactResult(message.envelope.data);
                    if (result) {
                        // Retire any outstanding pre-replacement query so late
                        // replies cannot restore archived turns into the view.
                        historyRequests.delete(message.session);
                        store.getState().invalidateHistory(message.session);
                        historyNeedsRecovery.add(message.session);
                        requestHistory(message.session, 0, 0, result.revision);
                    }
                } else if (message.envelope.event === 'history') {
                    const pending = historyRequests.get(message.session);
                    const raw = message.envelope.data as { request_id?: unknown } | null;
                    if (pending && (typeof raw?.request_id !== 'string'
                        || raw.request_id.length === 0)) {
                        failHistory(message.session,
                            'Worker returned a history page without a request ID.');
                        return;
                    }
                    if (pending && pending.id === raw?.request_id) {
                        const page = parseHistoryPage(raw);
                        if (!page) {
                            failHistory(message.session,
                                'Worker returned an invalid conversation history page.');
                            return;
                        }
                        if (pending.revision !== null && page.revision !== pending.revision) {
                            restartHistory(message.session, pending.retries);
                            return;
                        }
                        if (page.start !== pending.start || page.step !== pending.step
                            || !sameInputCursor(page.user_cursor, pending.userCursor)
                            || (page.next < page.total || page.next_step > 0)
                                && (page.next < pending.start
                                    || page.next === pending.start
                                        && page.next_step <= pending.step && !page.next_user_cursor)) {
                            failHistory(message.session,
                                'Worker returned an invalid conversation history page.');
                            return;
                        }
                        if (!store.getState().applyHistoryPage(message.session,
                            message.envelope, page)) {
                            failHistory(message.session,
                                'Worker returned a history page that did not fit the current load.');
                            return;
                        }
                        if (page.next < page.total || page.next_step > 0) {
                            if (!requestHistory(message.session, page.next,
                                page.next_step, page.revision, pending.retries, page.next_user_cursor)) {
                                failHistory(message.session,
                                    'Could not continue conversation history loading.');
                            }
                        } else {
                            historyRequests.delete(message.session);
                            historyNeedsRecovery.delete(message.session);
                        }
                    }
                } else if (message.envelope.event === 'history_error') {
                    const data = message.envelope.data as {
                        request_id?: unknown; message?: unknown;
                    } | null;
                    const pending = historyRequests.get(message.session);
                    if (pending && pending.id === data?.request_id) {
                        if (pending.revision !== null
                            && (pending.start > 0 || pending.step > 0 || pending.userCursor)) {
                            restartHistory(message.session, pending.retries);
                        } else {
                            failHistory(message.session,
                                typeof data?.message === 'string'
                                    ? data.message : 'Worker rejected the history query.');
                        }
                    }
                }
                return;
            case 'request':
                store.getState().applyRequest(message);
                return;
            case 'confirmation':
                store.getState().applyConfirmation(message);
                return;
            case 'process':
                store.getState().applyProcess(message);
                return;
            case 'connection':
                store.getState().applyConnection(message);
                if (message.connected) requestModelOptions(message.session);
                historyNeedsRecovery.add(message.session);
                if (!message.connected) {
                    // Both requests need a live worker. The panel socket can
                    // remain open while this worker connection disappears.
                    optionsRequested.delete(message.session);
                    store.getState().setCancelPending(message.session, false);
                    historyRequests.delete(message.session);
                    store.getState().endHistory(message.session);
                }
                return;
            case 'logs':
                store.getState().applyLogs(message);
                return;
            case 'snapshot':
                store.getState().applySnapshot(message);
                return;
            case 'accepted':
                store.getState().applyAccepted(message);
                return;
            case 'error':
                confirmations.rejected(message);
                store.getState().applyError(message);
                if (typeof message.question_id === 'string') {
                    pendingAnswers.delete(message.question_id);
                    store.getState().noteQuestionFailure(message.question_id,
                        message.message || 'the hub refused that answer');
                }
                const refusedInput = message.request as {
                    type?: unknown; session?: unknown; request_id?: unknown;
                } | undefined;
                if (refusedInput?.type === 'input' && typeof refusedInput.session === 'string'
                    && typeof refusedInput.request_id === 'string'
                    && store.getState().pendingExecutions.get(refusedInput.session)?.requestId
                        === refusedInput.request_id) {
                    store.getState().failInput(refusedInput.session, refusedInput.request_id,
                        message.message || 'the hub refused the input');
                }
                const refusedSubscription = message.request as {
                    type?: unknown; session?: unknown; since?: unknown; request_id?: unknown;
                } | undefined;
                if (refusedSubscription?.type === 'subscribe'
                    && typeof refusedSubscription.session === 'string'
                    && refusedSubscription.request_id === undefined) {
                    const sessionId = refusedSubscription.session;
                    const pending = legacySubscriptions.get(sessionId);
                    if (pending && (refusedSubscription.since === undefined
                        || refusedSubscription.since === pending.cursor)) {
                        // Rejection completes the outstanding legacy request
                        // just like a reply. Release only its session and send
                        // any explicitly queued replacement; never auto-retry.
                        legacySubscriptions.delete(sessionId);
                        flushLegacySubscription(sessionId);
                    }
                }
                const refusedSignal = message.request as {
                    type?: unknown; operation?: unknown; session?: unknown; request_id?: unknown;
                } | undefined;
                if (refusedSignal?.type === 'signal' && refusedSignal.operation === 'steer'
                    && typeof refusedSignal.session === 'string' && typeof refusedSignal.request_id === 'string') {
                    store.getState().failInput(refusedSignal.session, refusedSignal.request_id,
                        message.message || 'The current run could not accept this message.');
                }
                if (refusedSignal?.type === 'signal' && refusedSignal.operation === 'options'
                    && typeof refusedSignal.session === 'string') {
                    optionsRequested.delete(refusedSignal.session);
                }
                if (refusedSignal?.type === 'signal' && refusedSignal.operation === 'cancel'
                    && typeof refusedSignal.session === 'string') {
                    store.getState().setCancelPending(refusedSignal.session, false);
                }
                if (typeof message.request === 'object' && message.request !== null
                    && (message.request as { type?: unknown }).type === 'history') {
                    const session = (message.request as { session?: unknown }).session;
                    if (typeof session === 'string') {
                        historyRequests.delete(session);
                        store.getState().endHistory(session);
                    }
                }
                return;
            case 'pong':
                store.getState().finishPing(pendingPing, Date.now());
                return;
            default:
                // Unreachable while `HubMessage` is exhaustive, and the reason
                // `checkHubEnvelope` exists: a newer hub's message type is
                // counted and dropped rather than crashing the dispatch.
                store.getState().noteIgnoredFrame();
                return;
        }
    }

    /** Report a REST failure, distinguishing a rejected token from the rest. */
    function reportApiError(error: unknown, what: string): void {
        if (error instanceof ApiError) {
            if (error.unauthorized) {
                store.getState().setAuthRequired(true);
                return;
            }
            store.getState().setNotice('error', error.code, `${what}: ${error.message}`);
            return;
        }
        const detail = error instanceof Error ? error.message : String(error);
        store.getState().setNotice('error', 'internal_error', `${what}: ${detail}`);
    }

    return {
        confirmations,
        tokens,
        rest,
        store,

        async start() {
            // REST first: unlike a browser WebSocket, it reports 401 unambiguously.
            try {
                store.getState().setHub(await rest.meta());
            } catch (error) {
                reportApiError(error, 'hub metadata unavailable');
            }
            try {
                store.getState().upsertSessions((await rest.sessions()).sessions);
            } catch (error) {
                reportApiError(error, 'session list unavailable');
            }
            // A deep link is only honoured when the hub actually lists it;
            // `welcome` would otherwise clear the selection a moment later.
            const wanted = sessionFromUrl(loc);
            if (wanted && store.getState().sessions.has(wanted)) {
                store.getState().setSelected(wanted);
            }
            socket.connect();
        },

        stop() {
            confirmations.stop();
            socket.close();
        },

        select(sessionId) {
            const previous = store.getState().selected;
            if (previous === sessionId) return;
            store.getState().setSelected(sessionId);
            writeSessionToUrl(sessionId, loc, hist);
            if (previous) {
                invalidateAnswers(previous);
                subscribedSessions.delete(previous);
                subscriptionRequests.delete(previous);
                cancelLegacySubscription(previous);
                historyRequests.delete(previous);
                store.getState().endHistory(previous);
                socket.send({ type: 'unsubscribe', session: previous });
            }
            if (sessionId) subscribe(sessionId);
        },

        subscribe,

        reloadTranscript(sessionId) {
            if (store.getState().hasCapability('transcript-pages')
                && subscribe(sessionId, 0, true)) return;
            // A snapshot is the whole transcript, so the store replaces rather
            // than merges. This is also what makes `status_snapshot` — a
            // message the old panel never sent, leaving it with no way back
            // from a lost transcript — a working recovery path.
            const sent = socket.send({ type: 'status_snapshot', session: sessionId, since: 0 });
            if (sent) return;
            // The socket is not open, which is exactly when a reader most wants
            // the history back. `GET /api/sessions/:id/events` answers the same
            // question over HTTP, so there is a way through rather than only a
            // message that cannot be sent.
            void rest.events(sessionId, 0, 0)
                .then((result) => {
                    store.getState().mergeTranscript(sessionId, result.events, result.latest);
                })
                .catch((error: unknown) => {
                    const detail = error instanceof ApiError
                        ? error.message
                        : error instanceof Error ? error.message : String(error);
                    store.getState().setNotice('error', 'transcript_unavailable', detail);
                });
        },

        reloadHistory(sessionId) {
            return requestHistory(sessionId);
        },

        refreshConversation(sessionId) {
            this.reloadTranscript(sessionId);
            // A disconnected or older worker cannot serve history. The hub
            // transcript still refreshes, and the next subscription retries
            // the worker projection when it becomes available.
            this.reloadHistory(sessionId);
        },

        ping() {
            const at = Date.now();
            const sent = socket.send({ type: 'ping' });
            if (sent) {
                pendingPing = at;
                store.getState().beginPing(at);
            }
            return sent;
        },

        refreshSessions() {
            socket.send({ type: 'list_sessions' });
        },

        sendInput(sessionId, parts, operation = 'message', options, recovery, display, steerRunId) {
            // A session can exist before its worker starts. Do not create an
            // outbox entry or send an input frame until a worker is attached.
            reconcileExecutions();
            const state = store.getState();
            const session = state.sessions.get(sessionId);
            const view = state.views.get(sessionId);
            if (!session?.connected || session.kind === 'headless'
                || state.connection.state !== 'open' || state.pendingExecutions.has(sessionId)) return false;
            if (operation === 'steer') {
                // A stale composer must never turn steering into a new task or target a replacement run.
                if (!view?.runActive || view.cancelPending || !steerRunId || view.lastRunId !== steerRunId
                    || !state.hasCapability('steer') || !session.worker_capabilities?.includes('steer')
                    || !parts.length || (view.latestEvents.input_admitted?.data as { operation?: string })?.operation === 'compact') {
                    return false;
                }
                const requestId = newRequestId();
                state.beginInput(sessionId, requestId, parts, operation, recovery, display);
                const sent = socket.send({ type: 'signal', operation, session: sessionId, run_id: steerRunId,
                    request_id: requestId, content: [...parts] });
                if (!sent) store.getState().failInput(sessionId, requestId, 'the panel socket is not connected');
                return sent;
            }
            if (view?.runActive) return false;
            if (operation === 'compact' && (!store.getState().hasCapability('context-compact')
                || !session.worker_capabilities?.includes('context-compact'))) return false;
            // Read current choices here, not from a component render captured
            // before the operator changed Ask/Approve or the selected model.
            const currentOptions: PayloadOptions = {
                ...options,
                confirmation: { mode: state.confirmMode.get(sessionId) ?? 'ask' },
            };
            if (view?.modelCatalog?.worker_id === session.identity.worker_id
                && Object.keys(view.modelSelection).length > 0) {
                currentOptions.model = { ...view.modelSelection };
            }
            const requestId = newRequestId();
            // Reserve before publishing the outbox or touching the socket:
            // reentrant subscribers and same-tick clicks see the same guard.
            state.setPendingExecution(sessionId, {
                requestId, workerId: session.identity.worker_id, operation,
            });
            store.getState().beginInput(sessionId, requestId, parts, operation, recovery, display);
            const sent = socket.send({
                type: 'input',
                session: sessionId,
                request_id: requestId,
                operation,
                ...(operation === 'message' ? { content: [...parts] } : {}),
                options: currentOptions,
            });
            if (!sent) {
                store.getState().failInput(
                    sessionId, requestId, 'the panel socket is not connected',
                );
            }
            return sent;
        },

        sendSignal(sessionId, operation, runId) {
            if (operation === 'cancel' && store.getState().views.get(sessionId)?.cancelPending) {
                return false;
            }
            const sent = socket.send({
                type: 'signal',
                session: sessionId,
                operation,
                ...(runId ? { run_id: runId } : {}),
            });
            if (sent && operation === 'cancel') {
                store.getState().setCancelPending(sessionId, true);
            }
            return sent;
        },

        sendConfirmation(sessionId, confirmationId, decision, reason) {
            return confirmations.submit(sessionId, confirmationId, decision, reason);
        },

        answerQuestion(sessionId, questionId, answer) {
            const state = store.getState();
            if (!state.questionSnapshots.has(sessionId) || pendingAnswers.has(questionId)
                || !state.questions.get(sessionId)?.some(q => q.question_id === questionId)) return false;
            const sent = socket.send({
                type: 'question_answer', session: sessionId, question_id: questionId, answer,
            });
            if (sent) pendingAnswers.set(questionId, sessionId);
            return sent;
        },

        refreshLogs(sessionId, limit) {
            return socket.send({
                type: 'logs',
                session: sessionId,
                ...(limit === undefined ? {} : { limit }),
            });
        },

        async loadSnapshot(sessionId) {
            store.getState().beginSnapshot(sessionId);
            try {
                const view = await rest.snapshot(sessionId);
                store.getState().finishSnapshot(sessionId, view, null);
            } catch (error) {
                const detail = error instanceof ApiError
                    ? error.message
                    : error instanceof Error ? error.message : String(error);
                store.getState().finishSnapshot(sessionId, null, detail);
            }
        },

        async workerAction(sessionId, ...args) {
            const [action, argument] = args;
            try {
                const result = action === 'force-kill'
                    ? await rest.forceKill(sessionId, argument)
                    : await rest.worker(sessionId, action, argument);
                if (!result.ok) {
                    store.getState().setNotice(
                        'warn', action, ('error' in result ? result.error : undefined)
                            || `the hub refused to ${action}`,
                    );
                }
            } catch (error) {
                reportApiError(error, `${action} failed`);
            }
        },

        async createSession(sessionId, spec, computerUse) {
            try {
                const created = await rest.createSession(sessionId, spec, computerUse);
                store.getState().upsertSession(created.session);
                return true;
            } catch (error) {
                reportApiError(error, `could not create "${sessionId}"`);
                return false;
            }
        },

        async deleteSession(sessionId) {
            try {
                await rest.deleteSession(sessionId);
                return true;
            } catch (error) {
                reportApiError(error, `could not delete "${sessionId}"`);
                return false;
            }
        },

        async setToken(value) {
            // Clear private decoration immediately, before asynchronous auth or reconnect.
            store.getState().setHub(null);
            tokens.set(value);
            store.getState().setAuthRequired(false);
            try {
                store.getState().setHub(await rest.meta());
                store.getState().upsertSessions((await rest.sessions()).sessions);
            } catch (error) {
                reportApiError(error, 'that token was not accepted');
                return;
            }
            socket.reconnectNow();
        },
    };
}
