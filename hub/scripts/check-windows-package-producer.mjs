import { execFileSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import { parse } from 'yaml';

const workflowPath = '.github/workflows/windows-baseline.yml';

function packageDefinition(text) {
    const { jobs, ...settings } = parse(text, { merge: true });
    if (!jobs?.baseline || !jobs['installed-runtime']) throw new Error('Missing Windows baseline jobs');
    // Workflow-wide defaults, inputs, permissions and all producing steps can
    // affect the two files. Exclude the consumer only while it is downstream.
    if ([jobs['installed-runtime'].needs].flat().includes('baseline') &&
        !Object.values(jobs).some(job => [job.needs].flat().includes('installed-runtime'))) {
        delete jobs['installed-runtime'];
    }
    return { ...settings, jobs };
}

const at = revision => packageDefinition(execFileSync('git', ['show', revision + ':' + workflowPath], { encoding: 'utf8' }));
if (process.argv.length !== 4) throw new Error('Expected producer and verifier revisions');
if (!isDeepStrictEqual(at(process.argv[2]), at(process.argv[3]))) {
    console.error('Package-producing workflow definition changed. Dispatch the full baseline.');
    process.exitCode = 1;
}
