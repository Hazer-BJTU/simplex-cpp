/** Static checks only. Never send configuration text, paths or credentials to the picker. */
import { readFileSync } from 'node:fs';
import { parseDocument } from 'yaml';
import type { ComputerUseCheck, ConfigSelection } from '../../ui/configurations.ts';
import type { ComputerUseGrant } from '../../ui/protocol.ts';
import type { HubConfig } from '../config.ts';
import { configError, launchDocument, workerSnapshot } from '../configurations/store.ts';
import type { ConfigurationStore, LaunchDocument } from '../configurations/store.ts';
import { sessionLaunch } from '../configurations/session.ts';
import { isToolDeclaration, type ToolDeclaration } from '../configurations/tool-schemas.ts';
import { workerConfigPath } from '../launch/config-render.ts';
import { managedStartUnconfirmed, readManagedSession } from '../launch/managed-sessions.ts';
import { screenshotMapping } from './screenshots.ts';
import { directAct, directObserve } from './operations.ts';

function acceptsSpace(tool: ToolDeclaration, space: string): boolean {
    const { properties, required } = tool.argument_schema;
    const field = properties?.coordinate_space;
    // The worker fills defaults before dispatch. An omitted field reaches the Hub as pixels.
    if (space === 'pixels' && field?.default === undefined && !required?.includes('coordinate_space')) return true;
    return field?.type === 'string' && (!Array.isArray(field.enum) || field.enum.includes(space));
}

function inspect(yaml: string, mapped: boolean): ComputerUseCheck {
    const doc = parseDocument(yaml);
    if (doc.errors.length) throw configError('Cannot read the worker profile');
    const worker = doc.toJS({ maxAliasCount: 100 });
    const intrinsics = worker?.tools?.intrinsic;
    const enabled = (name: string) => intrinsics === undefined || (Array.isArray(intrinsics) && intrinsics.includes(name));
    const remote = worker?.hub_remote_call;
    const tools: unknown[] = Array.isArray(remote?.tools) ? remote.tools : [];
    const declarations = tools.filter(isToolDeclaration);
    const observations = declarations.filter(tool => tool.route === 'computer/observe' || tool.route === directObserve);
    if (!enabled('hub_remote_call') || !remote?.endpoint || !observations.length) {
        return { observationBlocked: 'Choose a worker profile with hub_remote_call and computer_observe (computer-use.yaml).' };
    }
    const direct = observations.some(tool => tool.route === directObserve);
    const check: ComputerUseCheck = { deliveryMode: direct ? 'direct' : 'reference' };
    if (!mapped) {
        check.observationBlocked = 'Set computerUse.screenshotDirectory in the launch profile and share the screenshot folder.';
        return check;
    }
    const actions = declarations.filter(tool => tool.route === 'computer/act' || tool.route === directAct);
    if ((direct || actions.some(tool => tool.route === directAct))
        && worker.providers?.[worker.driver_model]?.endpoint?.extras?.multimodal_tool_results !== true) {
        check.observationBlocked = 'Direct screenshots require endpoint.extras.multimodal_tool_results: true on the driver model.';
        return check;
    }
    if (!actions.length) {
        check.inputBlocked = 'Add computer_act to the worker profile to use input devices.';
    } else if (observations.some(tool => (tool.route === directObserve) !== direct)
        || actions.some(tool => (tool.route === directAct) !== direct)) {
        check.inputBlocked = 'Use the same screenshot delivery mode for computer_observe and computer_act.';
    } else if (!['pixels', 'normalized'].some(space => observations.some(tool => acceptsSpace(tool, space))
        && actions.some(tool => acceptsSpace(tool, space)))) {
        check.inputBlocked = 'Update computer_observe and computer_act together to use the same coordinate_space.';
    }
    if (!direct && (!enabled('modality_assist') || !worker.modality_assist_model)) {
        check.warning = 'For image analysis, enable modality_assist and select a vision model with modality_assist_model.';
    }
    return check;
}

export function profileCheck(store: ConfigurationStore, selected: ConfigSelection): ComputerUseCheck {
    const launch = launchDocument(store.read('launch', selected.launchConfig).text, store.config);
    const yaml = workerSnapshot(store.read('worker', selected.workerConfig).text);
    return inspect(yaml, !!screenshotMapping(store.config, launch));
}

/** Read one binding for both the edit guard and the declaration check. Once
 * bound, the manager prepares the worker from the allocation record. */
export function snapshotCheck(config: HubConfig, id: string): { check: ComputerUseCheck; dispatchPending: boolean } {
    let dispatchPending = false;
    try {
        const record = readManagedSession(config, id);
        dispatchPending = !!record && managedStartUnconfirmed(record);
        const launch = sessionLaunch(config, id)?.launch;
        if (record || launch) {
            const yaml = record?.configuration ?? readFileSync(workerConfigPath(config, id), 'utf8');
            const mapping = screenshotMapping(config, launch, record?.launcher.target);
            return { check: inspect(yaml, !!mapping), dispatchPending };
        }
    } catch { /* A damaged or missing snapshot must still permit revocation. */ }
    return { dispatchPending, check: {
        observationBlocked: 'A readable session snapshot with desktop tools is required. Check the session configuration.',
    } };
}

export function requireProfile(check: ComputerUseCheck, grant: ComputerUseGrant): void {
    if (check.observationBlocked) throw configError(check.observationBlocked);
    if (check.inputBlocked && (grant.mouse || grant.keyboard)) throw configError(check.inputBlocked);
}

/** Validate the exact expanded YAML about to be published, even if the picker saw a different revision. */
export function checkBeforeSave(config: HubConfig, grant: ComputerUseGrant | undefined) {
    return grant ? (launch: LaunchDocument, yaml: string) =>
        requireProfile(inspect(yaml, !!screenshotMapping(config, launch)), grant) : undefined;
}
