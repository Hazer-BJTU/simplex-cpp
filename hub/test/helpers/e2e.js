/**
 * @file shared preconditions for the end-to-end suite.
 *
 * The ordinary real-worker suite needs an executable worker and its prompt.
 * Local runs may skip when they are unavailable. SIMPLEX_E2E_REQUIRED=1 makes
 * missing runtime prerequisites fatal in selected CI runs. The separate Docker
 * lifetime suite remains opt-in through SIMPLEX_DOCKER_WORKER_TEST=1.
 *
 * `SIMPLEX_WORKER_BIN` overrides the in-tree default, which is how CI points
 * the suite at the *staged release* rather than at the build tree. The prompt
 * file is not configurable separately: the worker reads it from its own
 * installation directory.
 */
import { dirname, join, resolve } from 'node:path';
import { defaultConfig, hubRoot } from '../../src/config.ts';
import { startTestHub } from './hub.js';
import { workerUnavailableReason } from './worker-preconditions.js';

/** Worker executable under test. */
export const WORKER_BIN = process.env.SIMPLEX_WORKER_BIN
    ?? resolve(hubRoot, defaultConfig().worker.bin);

/** The default role prompt, which the worker reads beside its own executable. */
export const PROMPT_FILE = join(dirname(WORKER_BIN), 'prompts', 'default.yaml');

/** Use the staged worker's declarations even when the host sets custom schema roots. */
export const installedWorkerEnv = Object.fromEntries(Object.keys(process.env)
    .filter(name => /^SIMPLEX_.*_SCHEMA_DIR$/i.test(name)).map(name => [name, '']));

const required = process.env.SIMPLEX_E2E_REQUIRED === '1';
const unavailable = workerUnavailableReason(WORKER_BIN, { required });
if (required && unavailable) {
    throw new Error(`Required real-worker E2E unavailable: ${unavailable}`);
}

/** True when a real worker can be started. */
export const e2eAvailable = unavailable === null;

/** `false`, or the reason node:test should skip with. */
export const e2eSkip = e2eAvailable
    ? false
    : `real worker unavailable: ${unavailable}`;

/**
 * Start a hub that runs the real worker against the offline mock provider.
 *
 * @param {object} [overrides] extra hub configuration.
 */
export async function startE2eHub(overrides = {}) {
    const { worker = {}, mock = {}, ...rest } = overrides;
    return startTestHub({
        ...rest,
        worker: {
            bin: WORKER_BIN,
            threads: 2,
            confirmationTimeoutMs: 60000,
            stopTimeoutMs: 20000,
            ...worker,
            // Legacy JSON fixtures remain explicit even with other worker
            // overrides. The SQLite suite overrides this policy deliberately.
            persistence: { enabled: true, readable: true, backend: 'json', ...worker.persistence },
        },
        mock: { enabled: true, ...mock },
    });
}

/** Fetch JSON from a hub base URL. */
export async function api(base, path, options = {}) {
    const response = await fetch(`${base}${path}`, {
        ...options,
        headers: { 'Content-Type': 'application/json', ...(options.headers ?? {}) },
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
}
