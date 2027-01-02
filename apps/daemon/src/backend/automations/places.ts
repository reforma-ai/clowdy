import { delegationProfiles, delegationSettingsSchema, flattenAutomationSteps, isAgentStep } from '@clowdy/protocol';

import { deviceOpenness } from '../automationDevices/access';
import { automationMachineIds } from '../automationDevices/readiness';
import { queryOne } from '../database';
import { BackendError } from '../errors';
import { findActiveMachine } from '../machines/access';
import { readSpaceFolders } from '../tasks/folders';

import type {
    AutomationDocument,
    AutomationNameResolution,
    AutomationPlace,
    AutomationProblem,
    AutomationResolvers,
} from '@clowdy/protocol';
import type { BackendTransaction } from '../database';
import type { BackendStore } from '../store';

interface Named {
    id: string;
    name: string;
}

/** What the documents of a Space can name today. */
export interface SpacePlaces {
    teamId: string;
    /** The devices of the Organization. `open`: its automations may use it, here. */
    devices: (Named & { open: boolean })[];
    folders: Named[];
    roles: Named[];
}

/** What things were called when a version was saved, by ID: shown for those that are gone. */
export type KnownNames = Record<string, string>;

export async function placesOf(tx: BackendTransaction, store: BackendStore, spaceId: string): Promise<SpacePlaces> {
    const space = await queryOne<{ teamId: string }>(tx, 'SELECT "teamId" FROM spaces WHERE id=$1', [spaceId]);
    if (!space) throw new BackendError('not_found', 'Space not found');
    const devices: SpacePlaces['devices'] = [];
    for (const id of await automationMachineIds(tx, store, space.teamId)) {
        const machine = (await findActiveMachine(tx, id))!;
        const { user } = await deviceOpenness(tx, store, space.teamId, machine);
        const open = user !== null && (await store.access.canUseSpace(tx, spaceId, user.userId));
        devices.push({ id, name: machine.name, open });
    }
    return {
        teamId: space.teamId,
        devices,
        folders: (await readSpaceFolders(tx, spaceId)).map(({ id, name }) => ({ id, name })),
        roles: await rolesOf(tx, space.teamId, spaceId),
    };
}

/** The AI roles the Organization and the Space share through Cloud, over the built-in ones. */
async function rolesOf(tx: BackendTransaction, teamId: string, spaceId: string): Promise<Named[]> {
    let delegation: unknown;
    for (const [scope, id] of [
        ['space', spaceId],
        ['team', teamId],
    ]) {
        const row = await queryOne<{ value: string }>(
            tx,
            'SELECT value FROM scoped_settings WHERE scope=$1 AND "subjectId"=$2',
            [scope!, id!]
        );
        const own = row && (JSON.parse(row.value) as { delegation?: unknown }).delegation;
        // What the Organization decides stands over the Space, as in `BackendSettingsService.resolved`.
        if (own !== undefined && own !== null) delegation = own;
    }
    const settings = delegationSettingsSchema.safeParse(delegation ?? {});
    return delegationProfiles(settings.success ? settings.data : {}).map(({ id, label }) => ({ id, name: label }));
}

/** Reads names and IDs. An ID wins, so a document that was given out with one reads the same. */
export function resolversOf(places: SpacePlaces, names: KnownNames = {}): AutomationResolvers {
    const find = <T extends Named>(
        kind: string,
        all: readonly T[],
        text: string
    ): AutomationNameResolution & { found?: T } => {
        const wanted = text.trim().toLowerCase();
        const byId = all.find(({ id }) => id === text.trim());
        const found = byId ? [byId] : all.filter(({ name }) => name.trim().toLowerCase() === wanted);
        if (found.length > 1)
            return {
                status: 'ambiguous',
                choices: found.map(({ id }) => id),
                message: `Several ${kind}s are called "${text}". Name one by its ID: ${found.map(({ id }) => id).join(', ')}`,
            };
        if (!found[0]) return { status: 'missing', message: `There is no ${kind} "${names[text] ?? text}"` };
        return { status: 'ok', id: found[0].id, label: found[0].name, found: found[0] };
    };
    return {
        device: text => {
            const { found, ...resolution } = find('device', places.devices, text);
            return found && !found.open
                ? { status: 'missing', message: `The device "${found.name}" is not open to automations` }
                : resolution;
        },
        folder: text => {
            const { found: _, ...resolution } = find('folder', places.folders, text);
            return resolution;
        },
        role: text => {
            const { found: _, ...resolution } = find('role', places.roles, text);
            return resolution;
        },
    };
}

/** A copy of the document with the names of devices, folders and roles replaced. */
export function renamed(
    document: AutomationDocument,
    rename: (kind: 'device' | 'folder' | 'role', text: string) => string
): AutomationDocument {
    const copy = JSON.parse(JSON.stringify(document)) as AutomationDocument;
    if (copy.where?.device !== undefined) copy.where.device = rename('device', copy.where.device);
    if (copy.where?.folder !== undefined) copy.where.folder = rename('folder', copy.where.folder);
    for (const { step } of flattenAutomationSteps(copy.flow))
        if (isAgentStep(step) && step.role !== undefined) step.role = rename('role', step.role);
    return copy;
}

/** The document as people read it: today's names, the last known one of what is gone, and the ID where two things have one name. */
export function shown(document: AutomationDocument, places: SpacePlaces, names: KnownNames): AutomationDocument {
    const all = { device: places.devices, folder: places.folders, role: places.roles };
    return renamed(document, (kind, id) => {
        const today = all[kind].find(each => each.id === id);
        if (!today) return names[id] ?? id;
        const key = today.name.trim().toLowerCase();
        return all[kind].some(
            each => each !== today && (each.id === today.name || each.name.trim().toLowerCase() === key)
        )
            ? id
            : today.name;
    });
}

/** The role of each agent step that has one, by the ID of the step. */
export const roleIdsOf = (document: AutomationDocument): Record<string, string> =>
    Object.fromEntries(
        flattenAutomationSteps(document.flow).flatMap(({ id, step }) =>
            isAgentStep(step) && step.role !== undefined ? [[id, step.role]] : []
        )
    );

/** What the stored document names and is not there any more. */
export function missingPlace(
    document: AutomationDocument,
    places: SpacePlaces
): Exclude<AutomationProblem, 'not_verified'> | undefined {
    const { device, folder } = document.where ?? {};
    if (!places.devices.some(({ id, open }) => id === device && open)) return 'device_missing';
    if (folder !== undefined && !places.folders.some(({ id }) => id === folder)) return 'folder_missing';
    if (Object.values(roleIdsOf(document)).some(role => !places.roles.some(({ id }) => id === role)))
        return 'role_missing';
    return undefined;
}

export function placeOf(
    document: AutomationDocument,
    places: SpacePlaces,
    names: KnownNames
): AutomationPlace | undefined {
    const { device, folder } = document.where ?? {};
    if (device === undefined) return undefined;
    const nameOf = (all: Named[], id: string) => all.find(each => each.id === id)?.name ?? names[id] ?? id;
    return {
        machineId: device,
        machineName: nameOf(places.devices, device),
        ...(folder !== undefined && { folderId: folder, folderName: nameOf(places.folders, folder) }),
    };
}
