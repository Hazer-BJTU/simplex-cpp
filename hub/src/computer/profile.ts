/** Static checks only. Never send configuration text, paths or credentials to the picker. */
import { readFileSync } from 'node:fs';
import { parseDocument } from 'yaml';
import type { ComputerUseCheck, ConfigSelection } from '../../ui/configurations.ts';
import type { ComputerUseGrant } from '../../ui/protocol.ts';
import type { HubConfig } from '../config.ts';
import { configError, launchDocument, workerSnapshot } from '../configurations/store.ts';
import type { ConfigurationStore, LaunchDocument } from '../configurations/store.ts';
import { sessionLaunch } from '../configurations/session.ts';
import { workerConfigPath } from '../launch/config-render.ts';

function inspect(launch: LaunchDocument, yaml: string): ComputerUseCheck {
    const doc = parseDocument(yaml);
    if (doc.errors.length) throw configError('Cannot read the worker profile');
    const worker = doc.toJS({ maxAliasCount: 100 });
    const intrinsics = worker?.tools?.intrinsic;
    const enabled = (name: string) => intrinsics === undefined || (Array.isArray(intrinsics) && intrinsics.includes(name));
    const remote = worker?.hub_remote_call;
    const declares = (route: string) => Array.isArray(remote?.tools)
        && remote.tools.some((entry: unknown) => entry && typeof entry === 'object' && 'route' in entry && entry.route === route);
    if (!enabled('hub_remote_call') || !remote?.endpoint || !declares('computer/observe')) {
        return { observationBlocked: 'Choose a worker profile with hub_remote_call and computer_observe (computer-use.yaml).' };
    }
    const local = launch.management ? launch.management.target.kind === 'local' : launch.launcher.kind === 'simplex-worker';
    if (!local && !launch.computerUse?.screenshotDirectory) {
        return { observationBlocked: 'Set computerUse.screenshotDirectory in the launch profile and share the screenshot folder.' };
    }
    const check: ComputerUseCheck = {};
    if (!declares('computer/act')) check.inputBlocked = 'Add computer_act to the worker profile to use input devices.';
    if (!enabled('modality_assist') || !worker.modality_assist_model) {
        check.warning = 'For image analysis, enable modality_assist and select a vision model with modality_assist_model.';
    }
    return check;
}

export function profileCheck(store: ConfigurationStore, selected: ConfigSelection): ComputerUseCheck {
    const launch = launchDocument(store.read('launch', selected.launchConfig).text, store.config);
    const yaml = workerSnapshot(store.read('worker', selected.workerConfig).text);
    return inspect(launch, yaml);
}

export function snapshotCheck(config: HubConfig, id: string): ComputerUseCheck {
    try {
        const saved = sessionLaunch(config, id);
        if (saved) return inspect(saved.launch, readFileSync(workerConfigPath(config, id), 'utf8'));
    } catch { /* A damaged or missing snapshot must still permit revocation. */ }
    return { observationBlocked: 'A readable session snapshot with desktop tools is required. Check the session configuration.' };
}

export function requireProfile(check: ComputerUseCheck, grant: ComputerUseGrant): void {
    if (check.observationBlocked) throw configError(check.observationBlocked);
    if (check.inputBlocked && (grant.mouse || grant.keyboard)) throw configError(check.inputBlocked);
}

/** Validate the exact expanded YAML about to be published, even if the picker saw a different revision. */
export function checkBeforeSave(grant: ComputerUseGrant | undefined) {
    return grant ? (launch: LaunchDocument, yaml: string) => requireProfile(inspect(launch, yaml), grant) : undefined;
}
