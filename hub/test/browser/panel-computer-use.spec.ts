import { expect, test } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultConfig, hubRoot } from '../../src/config.ts';
import { createHub } from '../../src/hub.ts';
import { createLogger } from '../../src/log.ts';
import { ConfigurationStore, workerDocument } from '../../src/configurations/store.ts';

const screens = [{ width: 1280, height: 800, color: 'light' }, { width: 360, height: 640, color: 'dark' }] as const;
for (const mode of ['reference', 'direct']) for (const screen of screens) {
    test(`${mode} desktop permissions follow profile selection and explicit edits at ${screen.width}px`, async ({ page }, info) => {
        const config = defaultConfig();
        config.dataDir = await mkdtemp(join(tmpdir(), 'simplex-desktop-panel-'));
        config.listen.port = config.toolRequests.port = 0;
        config.computerUse.enabled = true;
        config.computerUse.authorization = 'session';
        config.computerUse.permissions.mouse = true;
        config.computerUse.permissions.keyboard = screen.width === 1280;
        const hub = createHub({ config, hubRoot, log: createLogger({ level: 'silent' }) });
        try {
            const { url } = await hub.start();
            const store = new ConfigurationStore(config);
            const doc = workerDocument(store.read('worker', 'default').text);
            const direct = mode === 'direct';
            if (direct) {
                doc.setIn(['providers', doc.get('driver_model'), 'endpoint', 'extras', 'multimodal_tool_results'], true);
            } else doc.set('modality_assist_model', doc.get('driver_model'));
            const schema_file = direct ? 'computer-use-direct.yaml' : 'computer-use.yaml';
            doc.set('hub_remote_call', { endpoint: '{{hub.tools_endpoint}}', tools: [{ schema_file }] });
            store.save('worker', 'desktop', doc.toString(), null);
            await page.setViewportSize({ width: screen.width, height: screen.height });
            await page.emulateMedia({ colorScheme: screen.color });
            await page.goto(url);
            await expect(page.getByText('connected', { exact: true })).toBeVisible();
            const create = async () => {
                if (screen.width < 768) await page.getByRole('button', { name: 'Open the session list' }).click();
                await page.getByRole('button', { name: 'Create a session', exact: true }).first().click();
            };
            await create();
            const dialog = page.getByRole('dialog');
            const observe = dialog.getByRole('checkbox', { name: 'Allow desktop observation' });
            const mouse = dialog.getByRole('checkbox', { name: 'Mouse control' });
            await expect(dialog).toContainText('computer_observe');
            await expect(observe).toBeDisabled();
            await dialog.getByLabel('new session id').fill('desktop');
            await dialog.getByLabel('Worker configuration').selectOption('desktop');
            await expect(observe).not.toBeChecked();
            await observe.check();
            await mouse.check();
            const keyboard = dialog.getByRole('checkbox', { name: 'Keyboard input' });
            if (config.computerUse.permissions.keyboard) {
                await keyboard.check();
            } else await expect(keyboard).toBeDisabled();
            await dialog.getByLabel('Launch configuration').selectOption('docker');
            await expect(dialog).toContainText('screenshotDirectory');
            await expect(observe).not.toBeChecked();
            await dialog.getByLabel('Launch configuration').selectOption('local');
            await observe.check();
            await expect(mouse).not.toBeChecked();
            await expect(keyboard).not.toBeChecked();
            const recipient = direct ? 'main model receives' : 'vision provider';
            await expect(dialog).toContainText(recipient);
            if (direct) {
                await expect(dialog).not.toContainText('vision provider');
                await expect(dialog.getByText(/Later requests may still include saved images/)).toBeInViewport({ ratio: 1 });
            }
            expect(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
            await expect(dialog.getByRole('button', { name: 'Create session' })).toBeInViewport({ ratio: 1 });
            await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeInViewport({ ratio: 1 });
            await page.screenshot({ path: info.outputPath('create.png'), animations: 'disabled' });
            await mouse.check();
            await dialog.getByRole('button', { name: 'Create session', exact: true }).click();
            const header = page.getByTestId('session-header');
            await expect(header).toContainText('Mouse');
            expect(hub.registry.require('desktop').computerUse).toEqual({ observe: true, mouse: true, keyboard: false });

            const edit = async () => {
                await page.getByRole('button', { name: 'More actions' }).click();
                await page.getByRole('menuitem', { name: 'Computer Use' }).click();
                await expect(page.getByRole('dialog', { name: 'Computer Use' })).toBeVisible();
            };
            await edit();
            await expect(dialog).toContainText(recipient);
            await page.screenshot({ path: info.outputPath('edit.png'), animations: 'disabled' });
            await mouse.uncheck();
            await dialog.getByRole('button', { name: 'Save changes' }).click();
            await expect(header).toContainText('View only');
            await edit();
            await observe.uncheck();
            if (direct) {
                await expect(dialog).toContainText(recipient);
                await expect(dialog).toContainText('Revoking access stops new screenshots and input');
                await expect(dialog).toContainText('Later requests may still include saved images');
            }
            await dialog.getByRole('button', { name: 'Save changes' }).click();
            await expect(header).not.toContainText('View only');
            expect(hub.registry.require('desktop').computerUse).toBeUndefined();
            await create();
            await expect(observe).toBeEnabled();
            await expect(observe).not.toBeChecked();
        } finally {
            await page.close();
            await hub.stop();
            await rm(config.dataDir, { recursive: true, force: true });
        }
    });
}
