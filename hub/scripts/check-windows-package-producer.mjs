import { execFileSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';

const workflowPath = '.github/workflows/windows-baseline.yml';
const verifierPaths = new Set([workflowPath, '.github/ci/README.md', '.github/ci/workflows.test.mjs',
    'cmake/windows/test/check_clean_runtime.ps1', 'hub/test/installed/windows-session.mjs']);

function packageDefinition({ jobs, ...settings }) {
    if (!jobs?.baseline || !jobs['installed-runtime']) throw new Error('Missing Windows baseline jobs');
    // Workflow-wide defaults, inputs, permissions and all producing steps can
    // affect the two files. Exclude the consumer only while it is downstream.
    if ([jobs['installed-runtime'].needs].flat().includes('baseline') &&
        !Object.values(jobs).some(job => [job.needs].flat().includes('installed-runtime'))) {
        delete jobs['installed-runtime'];
    }
    return { ...settings, jobs };
}

const [producer, verifier, option] = process.argv.slice(2);
if (!producer || !verifier || (option !== undefined && option !== '--paths-only') || process.argv.length > 5) {
    throw new Error('Expected producer and verifier revisions and optional --paths-only');
}
// Count both directory entries of a rename. NUL delimiters preserve Git filenames verbatim.
const changes = execFileSync('git', ['diff', '--no-renames', '--name-only', '-z', producer, verifier, '--'],
    { encoding: 'utf8' }).split('\0').filter(Boolean);
const changedInput = changes.find(path => !verifierPaths.has(path) && !path.startsWith('cmake/windows/test/clean-runtime/'));
if (changedInput) {
    console.error(`Package or build sources changed (${changedInput}). Dispatch the full baseline.`);
    process.exitCode = 1;
} else if (!option) {
    const { parse } = await import('yaml');
    const at = revision => packageDefinition(parse(execFileSync('git', ['show', revision + ':' + workflowPath],
        { encoding: 'utf8' }), { merge: true }));
    if (!isDeepStrictEqual(at(producer), at(verifier))) {
        console.error('Package-producing workflow definition changed. Dispatch the full baseline.');
        process.exitCode = 1;
    }
}
