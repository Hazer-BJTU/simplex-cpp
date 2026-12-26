/**
 * @file the interaction rebuild: what each D-group defect looks like now.
 *
 * Every test here is the closing of a numbered defect from the plan's §1.2, and
 * each is written so that it fails against the behaviour the old panel had. The
 * ones about focus and desperation are hard to express any other way: "opening
 * this dialog and pressing Enter must not decide anything" is not a property of
 * a function, it is a property of the page.
 */
import { expect, test } from '@playwright/test';
import {
    STUB, emit, modelResponse, open, runningSession, setSessions, stoppedSession, withSession,
} from './harness.ts';

async function withRunningSession(page: import('@playwright/test').Page): Promise<void> {
    await withSession(page, runningSession('demo'));
}

test('the header offers one primary action, and the state picks which (D8/D9/D10)', async ({ page }) => {
    await open(page);
    await page.getByTestId('session-row').click();

    // No process: Start is the primary action and Stop is not on screen at all,
    // rather than being present and disabled among nine peers.
    await expect(page.getByRole('button', { name: 'Start' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Stop' })).toHaveCount(0);

    await withRunningSession(page);
    await page.request.post(`${STUB}/__stub/emit`, {
        data: { session: 'demo', event: 'status', data: { active: false } },
    });
    await page.reload();
    await page.getByTestId('session-row').click();

    await expect(page.getByRole('button', { name: 'Stop' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Start' })).toHaveCount(0);
});

test('an exited Windows worker keeps its job cleanup action', async ({ page }) => {
    await open(page);
    const session = stoppedSession('demo');
    await withSession(page, { ...session, process: { ...session.process, process_group_cleanup_pending: true } });
    await page.reload();
    await page.getByTestId('session-row').click();
    await expect(page.getByRole('button', { name: 'Start' })).toBeDisabled();
    await page.getByRole('button', { name: 'More actions' }).click();
    await expect(page.getByRole('menuitem', { name: /Delete session/ })).toBeDisabled();
    await page.getByRole('menuitem', { name: 'Force kill', exact: true }).click();
    await expect(page.getByTestId('session-confirm')).toContainText('remaining processes in the Windows jobs');

    // Another client starts a worker while the old confirmation is open.
    const next = { ...runningSession('demo'), lifecycle_id: 'replacement-launch' };
    await withSession(page, next);
    await page.request.post(STUB + '/__stub/message', { data: { type: 'process', session: 'demo',
        process: next.process, lifecycle_id: next.lifecycle_id } });
    await expect(page.getByRole('button', { name: 'Stop', exact: true })).toBeVisible();
    await expect(page.getByTestId('session-confirm')).toHaveCount(0);
    const actions = async () => (await (await page.request.post(STUB + '/__stub/actions')).json()).actions;
    expect(await actions()).toHaveLength(0);
    await page.getByRole('button', { name: 'More actions' }).click();
    await page.getByRole('menuitem', { name: 'Force kill', exact: true }).click();
    await page.getByTestId('session-confirm').getByRole('button', { name: 'Force kill' }).click();
    await expect.poll(actions).toEqual([{ session: 'demo', action: 'force-kill', payload: { lifecycle_id: 'replacement-launch' } }]);
});

test('a restored parent can confirm cleanup of owned child jobs after losing its root PID', async ({ page }) => {
    await open(page);
    const parent = { ...stoppedSession('demo'), process: null, child_job_cleanup_pending: true };
    await withSession(page, parent);
    await page.reload();
    await page.getByTestId('session-row').click();
    await expect(page.getByRole('button', { name: 'Start' })).toBeDisabled();
    await page.getByRole('button', { name: 'More actions' }).click();
    await page.getByRole('menuitem', { name: 'Force kill', exact: true }).click();
    await expect(page.getByTestId('session-confirm')).toContainText('headless children');
    const request = page.waitForRequest(r => r.url().endsWith('/api/sessions/demo/force-kill'));
    await page.getByTestId('session-confirm').getByRole('button', { name: 'Force kill' }).click();
    expect((await request).postDataJSON()).toEqual({ lifecycle_id: parent.lifecycle_id });
});

test('a destructive action says what it will actually do (D27)', async ({ page }) => {
    await open(page);
    await withRunningSession(page);
    await page.reload();
    await page.getByTestId('session-row').click();

    await page.getByRole('button', { name: 'More actions' }).click();
    await page.getByRole('menuitem', { name: /Force kill/ }).click();

    // Explicit force-kill targets the group for either automatic escalation policy.
    const confirm = page.getByTestId('session-confirm');
    await expect(confirm).toContainText('whole process group');
    // It is answered in the page: no overlay, and focus is on the safe answer.
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(confirm.getByRole('button', { name: 'Cancel' })).toBeFocused();

    await page.getByRole('button', { name: 'Cancel' }).click();
    await expect(confirm).toHaveCount(0);

    // Changing automatic escalation leaves the explicit action's scope intact.
    await page.request.post(`${STUB}/__stub/settings`, {
        data: { force_kill_process_group: true },
    });
    await page.reload();
    await page.getByTestId('session-row').click();
    await page.getByRole('button', { name: 'More actions' }).click();
    await page.getByRole('menuitem', { name: /Force kill/ }).click();
    await expect(page.getByTestId('session-confirm')).toContainText(
        'whole process group',
    );
});

test('a dangerous action asks in the page, not a browser prompt (D27)', async ({ page }) => {
    const dialogs: string[] = [];
    page.on('dialog', (dialog) => { dialogs.push(dialog.message()); void dialog.dismiss(); });

    await open(page);
    await withSession(page, stoppedSession('demo'));
    await page.reload();
    await page.getByTestId('session-row').click();

    await page.getByRole('button', { name: 'More actions' }).click();
    await page.getByRole('menuitem', { name: /Delete session/ }).click();

    await expect(page.getByTestId('session-confirm')).toContainText('cannot be undone');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(dialogs).toEqual([]);
});

test('new-session form opens as a centered dialog with grouped actions', async ({ page }) => {
    await open(page);
    await page.getByRole('button', { name: 'Create a session' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    // The entrance animation scales the whole dialog. Measure its buttons
    // after it settles so separate boundingBox calls use the same geometry.
    await dialog.evaluate(async (node) => {
        await Promise.all(node.getAnimations().map((animation) => animation.finished));
    });
    const input = dialog.getByRole('textbox', { name: 'new session id' });
    await expect(input).toBeFocused();
    expect(await input.evaluate((node) => getComputedStyle(node).outlineStyle)).toBe('none');
    const bounds = await dialog.boundingBox();
    const viewport = page.viewportSize()!;
    expect(bounds).not.toBeNull();
    expect(Math.abs(bounds!.x + bounds!.width / 2 - viewport.width / 2)).toBeLessThan(2);
    expect(Math.abs(bounds!.y + bounds!.height / 2 - viewport.height / 2)).toBeLessThan(2);
    const cancel = await dialog.getByRole('button', { name: 'Cancel' }).boundingBox();
    const create = await dialog.getByRole('button', { name: 'Create session' }).boundingBox();
    expect(cancel).not.toBeNull();
    expect(create).not.toBeNull();
    expect(cancel!.y).toBe(create!.y);
    expect(create!.x).toBeGreaterThan(cancel!.x + cancel!.width);
    await input.press('Escape');
    await expect(dialog).toHaveCount(0);
});

test('an action that cannot run says why (D11)', async ({ page }) => {
    await open(page);
    await page.getByTestId('session-row').click();

    await page.getByRole('button', { name: 'More actions' }).click();
    // No process has been started, so there is nothing to restart or force-kill.
    await expect(page.getByRole('menuitem', { name: /Restart/ })).toHaveAttribute(
        'data-disabled', '',
    );
    await expect(page.getByText('no process is running')).toHaveCount(2);
});

test('an approval arrives without taking focus, and Enter decides nothing (D16)', async ({ page }) => {
    await open(page);
    await page.getByTestId('session-row').click();
    const trigger = page.locator('[data-testid="session-row"][data-session="demo"]');
    await trigger.focus();

    await page.request.post(`${STUB}/__stub/confirm`, {
        data: { session: 'demo', confirmation_id: 'c-1' },
    });

    const block = page.getByTestId('approval-block');
    await expect(block).toBeVisible();
    // The old panel's modal focused its own "hide" button, so a keystroke
    // dismissed an approval that had not been decided. The block asks in the
    // page and leaves focus exactly where the operator left it.
    await expect(trigger).toBeFocused();
    await page.keyboard.press('Enter');
    const decisions = await page.request.get(`${STUB}/__stub/decisions`);
    expect((await decisions.json()).decisions).toEqual([]);
    await expect(block).toBeVisible();
});

test('an unanswered approval stays in place and stays answerable (D17)', async ({ page }) => {
    await open(page);
    await page.getByTestId('session-row').click();
    await page.request.post(`${STUB}/__stub/confirm`, {
        data: { session: 'demo', confirmation_id: 'c-1' },
    });

    const block = page.getByTestId('approval-block');
    await expect(block).toBeVisible();
    // A re-render used to be enough to bring a hidden dialog back; a block
    // cannot come back because it never leaves. Traffic proves both halves.
    await emit(page, 'model_response', modelResponse('something else happened'));
    await expect(page.getByTestId('transcript')).toContainText('something else happened');
    await expect(block).toBeVisible();
    await block.getByRole('button', { name: 'Approve', exact: true }).click();
    expect((await (await page.request.get(`${STUB}/__stub/decisions`)).json()).decisions).toHaveLength(1);
});

test('a lost decision is reconciled before retry access is restored (D18)', async ({ page }) => {
    await open(page);
    await page.getByTestId('session-row').click();
    await page.request.post(`${STUB}/__stub/confirm`, {
        data: { session: 'demo', confirmation_id: 'c-1' },
    });

    const block = page.getByTestId('approval-block');
    await expect(block).toBeVisible();
    await block.getByRole('button', { name: 'Approve' }).click();

    // Suppress duplicate/opposite decisions while in flight. After a bounded
    // timeout, check the Hub's open prompts before restoring explicit retry.
    await expect(block.getByRole('button', { name: 'Approve' })).toBeDisabled();
    await expect(block.getByRole('button', { name: 'Deny' })).toBeDisabled();
    await expect(block.getByRole('button', { name: 'Approve' })).toBeEnabled({ timeout: 12_000 });
    await expect(block).toContainText('still lists this prompt as open');
    await block.getByRole('button', { name: 'Approve' }).click();

    const decisions = await page.request.get(`${STUB}/__stub/decisions`);
    expect((await decisions.json()).decisions).toHaveLength(2);
});

for (const [kind, args] of [
    ['command', { command: 'echo '.repeat(3000) }],
    ['edit', { path: '/tmp/example.cpp', old_str: 'old\n'.repeat(2000), new_str: 'new\n'.repeat(2000) }],
] as const) {
    test(`a long ${kind} approval stays answerable on a short viewport`, async ({ page }) => {
        await page.setViewportSize({ width: 390, height: 420 });
        await open(page);
        await page.getByRole('button', { name: 'Open the session list' }).click();
        await page.getByTestId('session-row').click();
        await page.request.post(`${STUB}/__stub/confirm`, {
            data: {
                session: 'demo', confirmation_id: `long-${kind}`,
                call: { name: kind === 'command' ? 'run_command' : 'str_replace_edit', arguments: args },
            },
        });

        const block = page.getByTestId('approval-block');
        await expect(block).toBeVisible();
        if (kind === 'edit') {
            await block.getByTestId('approval-disclosure').click();
        }
        // On a phone-sized viewport the decision area gives way to the composer
        // rather than the other way round: it is bounded, it scrolls, and the
        // long argument scrolls inside it. The actions stay one swipe away and
        // are never pushed behind the keyboard.
        const geometry = await page.evaluate(() => {
            const region = document.querySelector('.decisions-shell')!;
            const composer = document.querySelector('.composer-shell')!;
            const preview = (document.querySelector('[data-testid="approval-block"] [data-testid="approval-arguments"]')
                ?? document.querySelector('[data-testid="approval-block"] pre')) as HTMLElement;
            return {
                regionScrolls: region.scrollHeight > region.clientHeight,
                composerBottom: Math.round(composer.getBoundingClientRect().bottom),
                viewportHeight: window.innerHeight,
                previewScrolls: preview.scrollHeight > preview.clientHeight,
            };
        });
        expect(geometry.regionScrolls).toBe(true);
        expect(geometry.previewScrolls).toBe(true);
        expect(geometry.composerBottom).toBeLessThanOrEqual(geometry.viewportHeight);

        const approve = block.getByRole('button', { name: 'Approve', exact: true });
        await approve.scrollIntoViewIfNeeded();
        await expect(approve).toBeInViewport();
        await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeInViewport();
    });
}

test('the confirmation mode belongs to one session (D15)', async ({ page }) => {
    await page.request.post(`${STUB}/__stub/reset`);
    await setSessions(page, ['first', 'second']);
    await page.goto('/');
    await expect(page.getByText('connected', { exact: true })).toBeVisible();

    await page.getByTestId('session-row').filter({ hasText: 'first' }).click();
    const initialBounds = await page.locator('main > form').boundingBox();
    const confirmBounds = await page.getByRole('button', { name: /^confirmation/ }).boundingBox();
    await page.getByRole('button', { name: /^confirmation/ }).click();
    await page.getByRole('radio', { name: /approve/ }).check();

    // The mode that turns approvals off is shown without opening anything: the
    // old panel kept it in one `<select>` that was never reset, so choosing it
    // once silently applied it to every session opened afterwards.
    await expect(page.getByRole('button', { name: 'confirmation mode: approve' })).toContainText('Approve');
    await page.keyboard.press('Escape');
    expect(await page.locator('main > form').boundingBox()).toEqual(initialBounds);
    expect(await page.getByRole('button', { name: /^confirmation/ }).boundingBox()).toEqual(confirmBounds);
    await expect(page.getByText('approvals: approve')).toHaveCount(0);

    await page.getByTestId('session-row').filter({ hasText: 'second' }).click();
    await expect(page.getByText('approvals: approve')).toHaveCount(0);
    await page.getByRole('button', { name: /^confirmation/ }).click();
    await expect(page.getByRole('radio', { name: /^ask/ })).toBeChecked();

    // And the choice travels with the message that needs it.
    await page.getByLabel('message').fill('hello');
    await page.getByRole('button', { name: 'Send' }).click();
    const received = await page.request.get(`${STUB}/__stub/received`);
    const inputs = (await received.json()).received.filter(
        (message: { type: string }) => message.type === 'input',
    );
    expect(inputs.at(-1).options).toEqual({ confirmation: { mode: 'ask' } });
});

test('the composer offers Skills and clears the message on Escape', async ({ page }) => {
    await open(page);
    await page.getByTestId('session-row').click();

    await expect(page.getByLabel('Choose a skill')).toBeEnabled();

    await page.getByLabel('message').fill('look at this');
    await page.getByRole('button', { name: 'Send' }).click();

    const received = await page.request.get(`${STUB}/__stub/received`);
    const input = (await received.json()).received
        .filter((message: { type: string }) => message.type === 'input').at(-1);
    expect(input.content).toEqual([
        { type: 'text', raw: 'look at this', modality: 'text' },
    ]);

    await page.getByLabel('message').fill('scratch that');
    await page.getByLabel('message').press('Escape');
    await expect(page.getByLabel('message')).toHaveValue('');
});

test('an unattached worker cannot receive a message from the composer', async ({ page }) => {
    await open(page);
    await withSession(page, stoppedSession('demo'));
    await page.reload();
    await page.getByTestId('session-row').click();

    const message = page.getByLabel('message');
    await message.fill('send after the worker starts');
    await expect(page.getByRole('button', { name: 'Send' })).toBeDisabled();
    await message.press('Enter');
    await expect(message).toHaveValue('send after the worker starts');

    const response = await page.request.get(`${STUB}/__stub/received`);
    const received = (await response.json()).received;
    expect(received.some((entry: { type: string }) => entry.type === 'input')).toBe(false);

    await page.request.post(`${STUB}/__stub/connection`, { data: { connected: true } });
    await expect(page.getByRole('button', { name: 'Send' })).toBeEnabled();
    await page.getByRole('button', { name: 'Send' }).click();
    await expect.poll(async () => {
        const next = await page.request.get(`${STUB}/__stub/received`);
        return (await next.json()).received.filter(
            (entry: { type: string }) => entry.type === 'input').length;
    }).toBe(1);
});

test('one composer sends follow-ups by Enter or click and cancels only with an empty draft', async ({ page }) => {
    await open(page);
    await withSession(page, { ...runningSession('demo'), worker_capabilities: ['steer'] });
    await page.reload();
    await page.getByTestId('session-row').click();
    await emit(page, 'input_admitted', { operation: 'message' });
    await emit(page, 'run_started', {});
    const message = page.getByLabel('message');
    const send = page.getByRole('button', { name: 'Send', exact: true });
    const cancel = page.getByRole('button', { name: 'Cancel run', exact: true });
    await expect(cancel).toBeVisible();
    await message.fill('   ');
    await message.press('Enter');
    await expect(cancel).toBeEnabled();
    await message.fill('First change');
    await expect(cancel).toHaveCount(0);
    await send.click();
    await expect(message).toHaveValue('');
    await expect(cancel).toBeVisible();
    await message.fill('Second change');
    await message.press('Shift+Enter');
    await expect(send).toBeEnabled();
    await message.press('Enter');
    await expect(message).toHaveValue('');
    await expect(cancel).toBeEnabled();
    const sent = async () => (await (await page.request.get(STUB + '/__stub/received')).json()).received
        .filter((entry: { type: string; operation?: string }) => entry.type === 'input'
            || entry.operation === 'steer' || entry.operation === 'cancel');
    await expect.poll(async () => (await sent()).length).toBe(2);
    const signals = await sent();
    for (const signal of signals) {
        expect(signal).toMatchObject({ type: 'signal', operation: 'steer', run_id: 'stub-run' });
        expect(signal.options).toBeUndefined();
    }
    const request_ids = signals.map((m: { request_id: string }) => m.request_id);
    expect(new Set(request_ids).size).toBe(2);
    await emit(page, 'steer', { status: 'committed', request_ids });
    await expect(page.getByTestId('outbox-item').filter({ hasText: 'First change' })).toHaveCount(1);
    await expect(page.getByTestId('outbox-item').filter({ hasText: 'Second change' })).toHaveCount(1);
    await cancel.click();
    await expect.poll(async () => (await sent()).at(-1)?.operation).toBe('cancel');
});

test('two panels keep all three follow-ups on commit and reload, even with a partial preview', async ({ page, context }) => {
    await open(page);
    await withSession(page, { ...runningSession('demo'), worker_capabilities: ['steer', 'session-history'] });
    const settings = (data: unknown) => page.request.post(STUB + '/__stub/settings', { data });
    await settings({ historyEnabled: true, historyTurns: [] });
    const other = await context.newPage();
    for (const panel of [page, other]) {
        await panel.goto('/?session=demo');
        await expect(panel.getByText('connected', { exact: true })).toBeVisible();
    }
    await emit(page, 'input_admitted', { operation: 'message' });
    await emit(page, 'run_started', {});
    const texts = ['Change one', 'Change two', 'Change three'];
    const signals = async () => (await (await page.request.get(STUB + '/__stub/received')).json()).received
        .filter((entry: { operation?: string }) => entry.operation === 'steer');
    for (const [index, text] of texts.entries()) {
        const panel = index < 2 ? other : page;
        await expect(panel.getByRole('button', { name: 'Cancel run', exact: true })).toBeVisible();
        const message = panel.getByLabel('message');
        await message.fill(text);
        await message.press('Enter');
        await expect.poll(async () => (await signals()).length).toBe(index + 1);
        await emit(panel, 'steer', { status: 'pending', request_ids: [(await signals())[index].request_id] });
    }
    const request_ids = (await signals()).map((entry: { request_id: string }) => entry.request_id);
    const user = [texts[0], '\n\n', texts[1], '\n\n', texts[2]].map(raw => ({ type: 'text', modality: 'text', raw }));
    const turn = { index: 0, source: { worker_id: 'stub-worker', run_id: 'stub-run', request_id: request_ids[0] },
        user, steps: [], omitted_steps: 0, omitted_user_parts: 0 };
    // A legacy worker omits exactly the message the second panel just sent.
    await settings({ historyTurns: [{ ...turn, user: user.slice(0, 4), omitted_user_parts: 1 }] });
    await emit(page, 'steer', { status: 'committed', request_ids });
    const verify = async (panel: typeof page) => {
        const bubble = panel.getByTestId('restored-user-message');
        await expect(bubble).toContainText(/Change one\s+Change two\s+Change three/);
        await expect(panel.getByTestId('transcript')).not.toContainText('Waiting for the current step');
    };
    await verify(page);
    await expect(page.getByTestId('transcript')).toContainText('History omitted 1 input part');
    await settings({ historyTurns: [turn] });
    await emit(page, 'run_finished', { status: 'completed' });
    for (const panel of [page, other]) {
        await panel.reload();
        await verify(panel);
        await expect(panel.getByTestId('transcript')).not.toContainText('History omitted');
    }
});

test('the primary composer button cancels an active run and keeps the draft', async ({ page }) => {
    await open(page);
    await page.getByTestId('session-row').click();
    const message = page.getByLabel('message');
    await message.fill('keep for the next run');
    await emit(page, 'run_started', {});

    const cancel = page.getByRole('button', { name: 'Cancel run' });
    await expect(cancel).toBeVisible();
    await expect(page.getByRole('button', { name: 'Send' })).toHaveCount(0);
    await expect(page.locator('button[aria-label="Cancel"]')).toHaveCount(0);
    await message.press('Enter');
    await cancel.click();

    const response = await page.request.get(`${STUB}/__stub/received`);
    const received = (await response.json()).received;
    expect(received.some((entry: { type: string }) => entry.type === 'input')).toBe(false);
    expect(received.some((entry: { type: string; operation?: string }) => (
        entry.type === 'signal' && entry.operation === 'cancel'
    ))).toBe(true);
    await expect(message).toHaveValue('keep for the next run');
    const pending = page.getByRole('button', { name: 'Cancelling…' });
    await expect(pending).toBeDisabled();
    await expect(page.getByRole('status').filter({ hasText: 'interruptible boundary' })).toBeVisible();
    await pending.evaluate((button: HTMLButtonElement) => button.click());
    await page.keyboard.press('Alt+Enter');
    await expect(pending).toBeDisabled();
    await pending.evaluate((button: HTMLButtonElement) => button.click());
    const after = await page.request.get(`${STUB}/__stub/received`);
    expect((await after.json()).received.filter((entry: { type: string; operation?: string }) =>
        entry.type === 'signal' && entry.operation === 'cancel')).toHaveLength(1);
    await emit(page, 'run_finished', { status: 'cancelled' });
    await expect(pending).toHaveCount(0);
    await emit(page, 'run_started', {});
    const nextCancel = page.getByRole('button', { name: 'Cancel run' });
    await expect(nextCancel).toBeEnabled();
    await nextCancel.click();
    await expect(pending).toBeDisabled();
    await page.keyboard.press('Alt+Enter');
    await expect(pending).toBeDisabled();
    await expect(message).toHaveValue('keep for the next run');
});

test('a cancel without acknowledgement can be retried after panel reconnect', async ({ page }) => {
    await open(page);
    await page.getByTestId('session-row').click();
    await emit(page, 'run_started', {});
    await page.getByRole('button', { name: 'Cancel run' }).click();
    await expect(page.getByRole('button', { name: 'Cancelling…' })).toBeDisabled();
    await page.request.post(`${STUB}/__stub/down`);
    await expect(page.getByText('connected', { exact: true })).toHaveCount(0);
    await page.request.post(`${STUB}/__stub/up`);
    await expect(page.getByText('connected', { exact: true })).toBeVisible();
    const cancel = page.getByRole('button', { name: 'Cancel run' });
    await expect(cancel).toBeEnabled();
    await cancel.click();
    await expect(page.getByRole('button', { name: 'Cancelling…' })).toBeDisabled();
    const response = await page.request.get(`${STUB}/__stub/received`);
    expect((await response.json()).received.filter((entry: { type: string; operation?: string }) =>
        entry.type === 'signal' && entry.operation === 'cancel')).toHaveLength(2);
});

test('a cancel without acknowledgement can be retried after worker reconnect', async ({ page }) => {
    await open(page);
    await page.getByTestId('session-row').click();
    await emit(page, 'run_started', {});
    await page.getByRole('button', { name: 'Cancel run' }).click();
    await expect(page.getByRole('button', { name: 'Cancelling…' })).toBeDisabled();
    await page.request.post(`${STUB}/__stub/connection`, { data: { connected: false } });
    await page.request.post(`${STUB}/__stub/connection`, { data: { connected: true } });
    const cancel = page.getByRole('button', { name: 'Cancel run' });
    await expect(cancel).toBeEnabled();
    await cancel.click();
    await expect(page.getByRole('button', { name: 'Cancelling…' })).toBeDisabled();
    const response = await page.request.get(`${STUB}/__stub/received`);
    expect((await response.json()).received.filter((entry: { type: string; operation?: string }) =>
        entry.type === 'signal' && entry.operation === 'cancel')).toHaveLength(2);
});

test('a refused input restores the message draft', async ({ page }) => {
    await open(page);
    await page.getByTestId('session-row').click();
    await page.request.post(`${STUB}/__stub/settings`, { data: { refuseInput: true } });

    await page.getByRole('textbox', { name: 'message' }).fill('look at this');
    await page.getByRole('button', { name: 'Send' }).click();

    await expect(page.getByRole('textbox', { name: 'message' })).toHaveValue('look at this');

    await page.request.post(`${STUB}/__stub/settings`, { data: { refuseInput: false } });
    await page.getByRole('button', { name: 'Send' }).click();
    const received = await page.request.get(`${STUB}/__stub/received`);
    const inputs = (await received.json()).received.filter(
        (message: { type: string }) => message.type === 'input',
    );
    expect(inputs.at(-1).content).toEqual(inputs.at(-2).content);
});

test('the drawer shows one pane at a time, and only while it is open (A3)', async ({ page }) => {
    await open(page);
    await page.getByTestId('session-row').click();

    await expect(page.getByTestId('inspector')).toHaveCount(0);
    await page.getByRole('button', { name: 'Show inspector' }).click();
    await expect(page.getByTestId('inspector')).toBeVisible();

    // Visit every pane, then come back. The old inspector marked the others
    // `hidden` while its stylesheet said `display: flex`, so each one stayed on
    // screen at full height and the column grew with every click.
    // A status snapshot so the Run pane has something in it.
    await emit(page, 'status', { active: false, stopping: false, storage_failed: false, rejected_payloads: 0 });

    for (const name of ['Process', 'Logs', 'Snapshot']) {
        await page.getByRole('tab', { name }).click();
        await expect(page.getByRole('tabpanel')).toHaveCount(1);
    }
    await page.getByRole('tab', { name: 'Run' }).click();
    await expect(page.getByRole('tabpanel')).toHaveCount(1);
    await expect(page.getByRole('tabpanel')).toContainText('this panel');

    await page.getByRole('button', { name: 'Close' }).click();
    await expect(page.getByTestId('inspector')).toHaveCount(0);
});

test('the palette reaches everything the buttons do, from the keyboard', async ({ page }) => {
    await page.request.post(`${STUB}/__stub/reset`);
    await setSessions(page, ['alpha', 'beta']);
    await page.goto('/');
    await expect(page.getByText('connected', { exact: true })).toBeVisible();
    await page.getByTestId('session-row').filter({ hasText: 'alpha' }).click();

    await page.keyboard.press('ControlOrMeta+k');
    const commands = page.getByTestId('palette-command');
    await expect(commands.first()).toBeVisible();

    await page.getByLabel('filter commands').fill('beta');
    await expect(commands).toHaveCount(1);
    await commands.first().click();

    // Switching sessions is what the command did, and the URL follows.
    await expect(page.getByRole('heading', { name: 'beta' })).toBeVisible();
    expect(page.url()).toContain('session=beta');
});

test('the palette no longer offers the technical-details mode', async ({ page }) => {
    await open(page);
    await page.getByTestId('session-row').click();
    await emit(page, 'run_started', {});
    await emit(page, 'model_response', modelResponse('hi'));
    await expect(page.getByTestId('protocol-line')).toHaveCount(0);

    await page.keyboard.press('ControlOrMeta+k');
    await page.getByLabel('filter commands').fill('technical');
    await expect(page.getByTestId('palette-command')).toHaveCount(0);
    await expect(page.getByTestId('protocol-line')).toHaveCount(0);
});

test('a snapshot that arrives after a session switch is discarded (D25)', async ({ page }) => {
    await page.request.post(`${STUB}/__stub/reset`);
    await setSessions(page, ['first', 'second']);
    await page.goto('/');
    await expect(page.getByText('connected', { exact: true })).toBeVisible();

    // Make the fetch slow enough to switch sessions while it is in flight.
    await page.request.post(`${STUB}/__stub/snapshot-delay`, { data: { ms: 1500 } });

    await page.getByTestId('session-row').filter({ hasText: 'first' }).click();
    await page.getByRole('button', { name: 'Show inspector' }).click();
    await page.getByRole('tab', { name: 'Snapshot' }).click();
    await page.getByRole('button', { name: 'Load snapshot' }).click();

    // Leave before the answer arrives. The old pane awaited and then painted
    // whatever came back, so one session's state appeared under another's name.
    await page.getByTestId('session-row').filter({ hasText: 'second' }).click();
    await page.waitForTimeout(2000);

    await expect(page.getByRole('tabpanel')).not.toContainText('state for first');

    // Asking for the session actually on screen does show its own state.
    await page.getByRole('button', { name: 'Load snapshot' }).click();
    await expect(page.getByRole('tabpanel')).toContainText('state for second', { timeout: 10_000 });
});

test('the hub can be timed from the palette (D28)', async ({ page }) => {
    await open(page);
    await page.getByTestId('session-row').click();

    await page.keyboard.press('ControlOrMeta+k');
    await page.getByLabel('filter commands').fill('ping');
    await page.getByTestId('palette-command').first().click();

    const received = await page.request.get(`${STUB}/__stub/received`);
    const pings = (await received.json()).received.filter(
        (message: { type: string }) => message.type === 'ping',
    );
    // The old panel handled `pong` and never sent `ping`, which left the hub's
    // heartbeat dead protocol surface.
    expect(pings.length).toBeGreaterThan(0);
});

test('a transcript can be recovered over HTTP when the socket is down (D28)', async ({ page }) => {
    await open(page);
    await emit(page, 'model_response', modelResponse('history from the hub'));
    await page.getByTestId('session-row').click();
    await expect(page.getByTestId('transcript')).toContainText('history from the hub');

    // Every request the panel makes to the events route, so the test can tell
    // the fallback fired rather than merely that the words are still on screen.
    const recoveries: string[] = [];
    page.on('request', (request) => {
        if (request.url().includes('/events')) recoveries.push(request.url());
    });

    // The hub goes down: it refuses upgrades and closes what it has. Reloading
    // then brings the panel up with no subscription, an empty store, and a hub
    // that still has the transcript — the situation the old panel had no way
    // out of, because it had no HTTP path at all.
    await page.request.post(`${STUB}/__stub/down`);
    await page.reload();
    await expect(page.getByText('refused this connection')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('transcript')).not.toContainText('history from the hub');

    await page.keyboard.press('ControlOrMeta+k');
    await page.getByLabel('filter commands').fill('Refresh conversation');
    await page.getByLabel('filter commands').press('Enter');
    await expect(page.getByTestId('transcript')).toContainText('history from the hub');
    expect(recoveries.length).toBeGreaterThan(0);
    await page.request.post(`${STUB}/__stub/up`);
});


test('session plan shares the conversation area, restores on reload and hides when cleared', async ({ page }) => {
    await open(page);
    await withRunningSession(page);
    await page.getByTestId('session-row').click();
    const planTab = page.getByRole('tab', { name: 'Plan', exact: true });
    const conversationTab = page.getByRole('tab', { name: 'Conversation', exact: true });
    await expect(planTab).toHaveCount(0);
    const update = async (markdown: string, revision: number) => {
        await page.request.post(`${STUB}/__stub/plan`, { data: {
            session: 'demo', plan: { markdown, revision, updated_at: null },
        } });
    };
    await update('- [x] Inspect\n- [ ] Implement\n' + 'Long plan line\n\n'.repeat(80), 1);
    await expect(planTab).toBeVisible();
    await expect(conversationTab).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByTestId('plan-content')).not.toBeVisible();
    const composer = page.getByRole('textbox', { name: 'message', exact: true });
    const before = await composer.boundingBox();
    await planTab.click();
    await expect(page.getByTestId('plan-content')).toBeVisible();
    await expect(page.getByTestId('transcript')).not.toBeVisible();
    await expect(page.getByTestId('plan-content').getByRole('checkbox').first()).toBeDisabled();
    expect(await composer.boundingBox()).toEqual(before);
    expect(await page.getByTestId('plan-content').evaluate((node) => node.scrollHeight > node.clientHeight)).toBe(true);
    await conversationTab.click();
    await expect(page.getByTestId('transcript')).toBeVisible();
    await planTab.focus();
    await page.keyboard.press('ArrowLeft');
    await expect(conversationTab).toHaveAttribute('aria-selected', 'true');
    await page.reload();
    await expect(planTab).toBeVisible();
    await expect(conversationTab).toHaveAttribute('aria-selected', 'true');
    await planTab.click();
    await update('', 2);
    await expect(planTab).toHaveCount(0);
    await expect(page.getByTestId('transcript')).toBeVisible();
    await update('New plan', 3);
    await expect(conversationTab).toHaveAttribute('aria-selected', 'true');
});

test('Inspector distinguishes an oversized JSON snapshot from missing state', async ({ page }) => {
    await open(page);
    await page.getByTestId('session-row').click();
    await page.getByRole('button', { name: 'Show inspector' }).click();
    await page.getByRole('tab', { name: 'Snapshot' }).click();
    const reason = 'state.json exceeds the 8 MiB local snapshot limit.';
    await page.route('**/api/sessions/*/snapshot', route => route.fulfill({ json: {
        session_id: 'demo', backend: 'json', state: null, state_error: reason, readable: null, files: {},
    } }));
    await page.getByRole('button', { name: 'Load snapshot' }).click();
    const pane = page.getByRole('tabpanel');
    await expect(pane).toContainText(reason);
    await expect(pane).not.toContainText('no persisted current state');
    await expect(pane).not.toContainText('returned by the worker manager');
});

test('SQLite Inspector bounds its preview and clears legacy readable presentation', async ({ page }) => {
    await open(page);
    await page.getByTestId('session-row').click();
    await page.getByRole('button', { name: 'Show inspector' }).click();
    await page.getByRole('tab', { name: 'Snapshot' }).click();
    await page.getByRole('button', { name: 'Load snapshot' }).click();
    await page.getByRole('button', { name: 'show readable.md' }).click();
    await expect(page.getByRole('tabpanel')).toContainText('# readable');

    await page.route('**/api/sessions/*/snapshot', (route) => route.fulfill({ json: {
        session_id: 'demo', backend: 'sqlite', revision: 7,
        state: { marker: 'decoded database state', payload: 'x'.repeat(100_000) },
        readable: null, files: {},
    } }));
    await page.getByRole('button', { name: 'Load snapshot' }).click();
    const pane = page.getByRole('tabpanel');
    await expect(pane).toContainText('SQLite · decoded current state');
    await expect(pane).toContainText('decoded database state');
    await expect(pane).toContainText('Inspector preview truncated');
    await expect(pane).not.toContainText('# readable');
    expect((await pane.locator('pre').innerText()).length).toBeLessThan(66_000);
});
