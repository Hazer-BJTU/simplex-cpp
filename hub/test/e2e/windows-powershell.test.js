/** Exercise the real worker's startup selection and the model-visible tool declaration. */
import assert from 'node:assert/strict';
import { cpSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { it } from 'node:test';
import { parse, stringify } from 'yaml';
import { e2eSkip, installedWorkerEnv, startE2eHub, WORKER_BIN } from '../helpers/e2e.js';
import { connectWorker, until } from '../helpers/worker.js';

it('selects PowerShell once, keeps the selector private and rejects an unavailable required engine',
    { skip: process.platform !== 'win32' || e2eSkip, timeout: 90000 }, async t => {
        const ctx = await startE2eHub();
        const panel = await connectWorker(ctx.wsBase + '/panel/ws');
        t.after(async () => {
            await panel.close();
            await ctx.hub.stop();
            rmSync(ctx.config.dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        });
        const installed = join(dirname(WORKER_BIN), 'schemas', 'process');
        const schemas = join(ctx.config.dataDir, 'process schemas');
        cpSync(existsSync(installed) ? installed
            : join(import.meta.dirname, '../../../tools/intrinsic/toolsets/process/schemas'), schemas, { recursive: true });
        const path = join(schemas, 'run_command.yaml');
        const declaration = parse(readFileSync(path, 'utf8'));
        assert.deepEqual(declaration.config.windows_shell, { mode: 'auto' });
        const configure = settings => {
            declaration.config.windows_shell = settings;
            writeFileSync(path, stringify(declaration));
        };
        const requests = [];
        let args;
        ctx.hub.mock.scenarioDelta = (_scenario, body) => {
            requests.push(body);
            if (!args || body.messages.at(-1).role === 'tool') return { text: 'done' };
            return { toolCall: { index: 0, id: 'call-' + requests.length, type: 'function',
                function: { name: 'run_command', arguments: JSON.stringify(args) } } };
        };
        const probe = '[Console]::Write("engine=$($PSVersionTable.PSEdition) $($PSVersionTable.PSVersion)")';
        const run = async (id, script, { afterStartup, missingDirectory } = {}) => {
            const spec = { provider: 'mock', model: 'mock-auto',
                env: { ...installedWorkerEnv, SIMPLEX_PROCESS_SCHEMA_DIR: schemas } };
            const session = ctx.hub.registry.create(id, spec);
            const started = await ctx.hub.supervisor.start(session);
            assert.equal(started.ok, true, started.error);
            await until(() => session.connected && session.workerCapabilities, { timeout: 15000 });
            afterStartup?.();
            const seen = panel.messages.length;
            panel.send({ type: 'subscribe', session: id });
            await panel.waitFor(m => m.type === 'subscribed' && panel.messages.indexOf(m) >= seen);
            requests.length = 0;
            args = script && { command: script, expected_runtime_milliseconds: 15000, working_directory: missingDirectory };
            panel.send({ type: 'input', session: id, request_id: id,
                content: [{ type: 'text', modality: 'text', raw: id }] });
            if (script) {
                const { confirmation } = await panel.waitFor(m => m.type === 'confirmation' && m.open
                    && panel.messages.indexOf(m) >= seen, { timeout: 10000 });
                assert.equal(confirmation.call.name, 'run_command');
                assert.equal(confirmation.call.arguments.command, script);
                assert.doesNotMatch(JSON.stringify(confirmation.call.arguments), /windows_shell|pwsh\.exe/i);
                panel.send({ type: 'confirmation', session: id,
                    confirmation_id: confirmation.confirmation_id, decision: 'approved' });
            }
            const { envelope } = await panel.waitFor(m => m.envelope?.event === 'run_finished'
                && m.envelope.request_id === id, { timeout: 20000 });
            assert.equal(envelope.data.status, 'completed');
            assert.equal((await ctx.hub.supervisor.stop(session)).ok, true);
            const tools = requests[0].tools.map(entry => entry.function);
            assert.ok(tools.some(tool => tool.name === 'spawn_process'));
            const tool = tools.find(tool => tool.name === 'run_command');
            if (!script) return assert.equal(tool, undefined);
            assert.ok(tool);
            assert.doesNotMatch(JSON.stringify(tool), /windows_shell|pwsh\.exe/i);
            const result = requests.at(-1).messages.at(-1);
            assert.equal(result.role, 'tool');
            const output = result.content;
            if (missingDirectory) {
                assert.match(output, /while spawning the process/);
                assert.match(output, /invalid working directory/);
                assert.ok(output.includes(missingDirectory), output);
                assert.match(output, /Win32 error 267/);
                assert.doesNotMatch(output, /pwsh\.exe|powershell\.exe/i);
                return { output };
            }
            assert.match(output, /engine=(Desktop 5\.1\.|Core 7\.)/);
            const version = output.match(/engine=Core (7\.\d+\.\d+)/)?.[1] ?? '5.1';
            assert.ok(tool.description.includes('PowerShell ' + version), tool.description);
            return { output, version };
        };
        const auto = await run('packaged', probe);
        configure({ mode: 'pwsh' });
        if (auto.version === '5.1') await run('unavailable');
        else assert.equal((await run('required', probe)).version, auto.version);

        const executable = process.env.SIMPLEX_TEST_PWSH_EXECUTABLE;
        await t.test('a pinned ZIP stays active until restart and its path stays local', {
            skip: !executable && process.env.SIMPLEX_E2E_REQUIRED !== '1' && 'run check_powershell.py --hub-worker',
        }, async () => {
            assert.ok(executable, 'The required Windows baseline must provide a pinned ZIP');
            const pinned = { mode: 'pwsh', executable };
            configure(pinned);
            const node = process.execPath.replaceAll("'", "''");
            const native = await run('pinned', probe + "\n& '" + node
                + "' -e 'console.log(JSON.stringify(process.argv.slice(1)))' 'a\"b' '' 'two words' && Write-Output '猫'",
                { afterStartup: () => configure({ mode: 'powershell' }) });
            assert.equal(native.version, process.env.SIMPLEX_TEST_POWERSHELL_VERSION);
            assert.ok(native.output.includes(JSON.stringify(['a"b', '', 'two words'])), native.output);
            assert.match(native.output, /猫/);
            assert.equal((await run('restarted', probe)).version, '5.1');

            configure(pinned);
            const failure = await run('bad-directory', 'Write-Output ok', { missingDirectory: join(schemas, 'missing') });
            assert.ok(!failure.output.includes(dirname(executable)));
        });
        configure(undefined);
        assert.equal((await run('legacy', probe)).version, '5.1');
        configure({ mode: 'pwsh', executable: join(schemas, 'missing', 'pwsh.exe') });
        await run('missing');
        configure({ mode: 'auto', executable: 'pwsh.exe' });
        await run('invalid');
    });
