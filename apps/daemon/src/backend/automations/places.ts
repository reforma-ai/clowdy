import {
    assignableRoles,
    assigneeKey,
    changesBetween,
    flattenAutomationSteps,
    isAgentStep,
    repositoryIdentityOf,
} from '@clowdy/protocol';

import { deviceOpenness } from '../automationDevices/access';
import { automationMachineIds } from '../automationDevices/readiness';
import { queryAll, queryOne } from '../database';
import { BackendError } from '../errors';
import { findActiveMachine } from '../machines/access';
import { rolesOfOrganization } from '../organizationRoles';
import { listSpaceLabels, listSpaceStatuses } from '../tasks/context';
import { readSpaceFolders } from '../tasks/folders';

import type {
    AutomationChange,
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
    /** `repository`: which one it is a checkout of (`repositoryKey`). The first folder is the one of an automation that names none. */
    folders: (Named & { repository?: string })[];
    roles: Named[];
    /** What the conditions of a task trigger name. */
    statuses: Named[];
    labels: Named[];
    /** People of the Space and roles that can be assigned, by `assigneeKey`. */
    assignees: Named[];
    /** The services the Organization has connected, which the triggers by their events name. */
    connections: (Named & { service: string; account: string })[];
}

/** What things were called when a version was saved, by ID: shown for those that are gone. The account of a connection is there by `accountKey`. */
export type KnownNames = Record<string, string>;
export const accountKey = (connectionId: string) => `account:${connectionId}`;

/** The same for every address of a repository. The sites do not tell upper and lower case apart. */
export const repositoryKey = (address: string): string | undefined => repositoryIdentityOf(address)?.toLowerCase();

/** The repository a stored document works in. */
export const repositoryOf = (
    { where: { folder } = {} }: AutomationDocument,
    { folders }: Pick<SpacePlaces, 'folders'>
): string | undefined => (folder === undefined ? folders[0] : folders.find(({ id }) => id === folder))?.repository;

export async function placesOf(tx: BackendTransaction, store: BackendStore, spaceId: string): Promise<SpacePlaces> {
    const space = await queryOne<{ teamId: string }>(tx, 'SELECT "teamId" FROM spaces WHERE id=$1', [spaceId]);
    if (!space) throw new BackendError('not_found', 'Space not found');
    const { roles } = await rolesOfOrganization(tx, space.teamId);
    const people = await store.access.usersOf(tx, { id: spaceId, teamId: space.teamId });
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
        folders: (await readSpaceFolders(tx, spaceId)).map(({ id, name, git }) => {
            const repository = git && repositoryKey(git.url);
            return { id, name, ...(repository && { repository }) };
        }),
        roles: roles.map(({ id, label }) => ({ id, name: label })),
        statuses: await listSpaceStatuses(tx, spaceId),
        labels: await listSpaceLabels(tx, spaceId),
        assignees: [
            ...people.map(({ id, name }) => ({ id: assigneeKey({ kind: 'user', id }), name })),
            ...assignableRoles(roles).map(({ id, label }) => ({ id: assigneeKey({ kind: 'role', id }), name: label })),
        ],
        connections: await queryAll<SpacePlaces['connections'][number]>(
            tx,
            'SELECT id, name, service, account FROM integration_connections WHERE "teamId"=$1 ORDER BY "nameKey"',
            [space.teamId]
        ),
    };
}

const PLURAL: Record<string, string> = { status: 'statuses', 'person or role': 'people or roles' };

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
                message: `Several ${PLURAL[kind] ?? `${kind}s`} are called "${text}". Name one by its ID: ${found.map(({ id }) => id).join(', ')}`,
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
        status: text => {
            const { found: _, ...resolution } = find('status', places.statuses, text);
            return resolution;
        },
        label: text => {
            const { found: _, ...resolution } = find('label', places.labels, text);
            return resolution;
        },
        assignee: text => {
            // The bare ID of a person or a role is as good as the key.
            const keys = (['user', 'role'] as const).map(kind => assigneeKey({ kind, id: text.trim() }));
            const key = places.assignees.find(({ id }) => keys.includes(id))?.id;
            const { found: _, ...resolution } = find('person or role', places.assignees, key ?? text);
            return resolution;
        },
        connection: text => {
            const { found: _, ...resolution } = find('connection', places.connections, text);
            return resolution;
        },
    };
}

type NameKind = 'device' | 'folder' | 'role' | 'status' | 'label' | 'assignee' | 'connection';

/** A copy of the document with the names of everything it names replaced. */
export function renamed(
    document: AutomationDocument,
    rename: (kind: NameKind, text: string) => string
): AutomationDocument {
    const copy = JSON.parse(JSON.stringify(document)) as AutomationDocument;
    if (copy.where?.device !== undefined) copy.where.device = rename('device', copy.where.device);
    if (copy.where?.folder !== undefined) copy.where.folder = rename('folder', copy.where.folder);
    for (const trigger of copy.triggers) {
        if (trigger.type === 'event') trigger.connection = rename('connection', trigger.connection);
        if (trigger.type !== 'task') continue;
        const { when } = trigger;
        if (when.status) when.status = when.status.map(each => rename('status', each));
        if (when.labels) when.labels = when.labels.map(each => rename('label', each));
        if (when.assignees) when.assignees = when.assignees.map(each => rename('assignee', each));
    }
    for (const { step } of flattenAutomationSteps(copy.flow))
        if (isAgentStep(step) && step.role !== undefined) step.role = rename('role', step.role);
    return copy;
}

/** The document as people read it: today's names, the last known one of what is gone, and the ID where two things have one name. */
export function shown(document: AutomationDocument, places: SpacePlaces, names: KnownNames): AutomationDocument {
    const all: Record<NameKind, Named[]> = {
        device: places.devices,
        folder: places.folders,
        role: places.roles,
        status: places.statuses,
        label: places.labels,
        assignee: places.assignees,
        connection: places.connections,
    };
    return renamed(document, (kind, id) => {
        const today = all[kind].find(each => each.id === id);
        // A role that may not be assigned any more fits no task, and has its name still.
        if (!today && kind === 'assignee')
            return (
                places.roles.find(role => assigneeKey({ kind: 'role', id: role.id }) === id)?.name ?? names[id] ?? id
            );
        if (!today) return names[id] ?? id;
        const key = today.name.trim().toLowerCase();
        return all[kind].some(
            each => each !== today && (each.id === today.name || each.name.trim().toLowerCase() === key)
        )
            ? id
            : today.name;
    });
}

interface Shown {
    document: AutomationDocument;
    names: KnownNames;
}

const connectionIds = ({ triggers }: AutomationDocument) =>
    triggers.flatMap(trigger => (trigger.type === 'event' ? [trigger.connection] : []));

/**
 * What changed between two stored versions, in the words of `shown`. A connection that is in only one of them comes with its account, and with its ID when that is the same
 * too: another one can have the name of one that is gone, and whoever confirms the change has to see that the events come from elsewhere.
 */
export function changesOf(from: Shown | undefined, to: Shown, places: SpacePlaces): AutomationChange[] {
    const [before, after] = [from ? connectionIds(from.document) : [], connectionIds(to.document)];
    const names = { ...to.names, ...from?.names };
    const labels = new Map<string, string>();
    for (const id of new Set([...before, ...after])) {
        if (before.includes(id) && after.includes(id)) continue;
        const connection = places.connections.find(each => each.id === id);
        const name = connection?.name ?? names[id] ?? id;
        const account = connection?.account ?? names[accountKey(id)];
        labels.set(id, account && account !== name ? `${name} (${account})` : name);
    }
    const keys = [...labels.values()].map(label => label.toLowerCase());
    const isShared = (label: string) => keys.filter(key => key === label.toLowerCase()).length > 1;
    const inWords = ({ document, names: known }: Shown) => {
        const words = shown(document, places, known);
        for (const [index, trigger] of document.triggers.entries()) {
            const label = trigger.type === 'event' ? labels.get(trigger.connection) : undefined;
            const said = words.triggers[index]!;
            if (label !== undefined && trigger.type === 'event' && said.type === 'event')
                said.connection = isShared(label) ? `${label} ${trigger.connection}` : label;
        }
        return words;
    };
    return changesBetween(from && inWords(from), inWords(to));
}

/** The role of each agent step that has one, by the ID of the step. */
export const roleIdsOf = (document: AutomationDocument): Record<string, string> =>
    Object.fromEntries(
        flattenAutomationSteps(document.flow).flatMap(({ id, step }) =>
            isAgentStep(step) && step.role !== undefined ? [[id, step.role]] : []
        )
    );

export const PLACE_TEXT = {
    device_missing: 'The device is gone or not open to automations',
    folder_missing: 'The folder is gone from the Space',
    role_missing: 'A role is gone',
} satisfies Partial<Record<AutomationProblem, string>>;

/** Whether a task trigger of the stored document can never fit, since everything that one of its fields names is gone. */
export const hasDeadCondition = ({ triggers }: AutomationDocument, places: SpacePlaces): boolean =>
    triggers.some(trigger => {
        if (trigger.type !== 'task') return false;
        const { status, labels, assignees } = trigger.when;
        const isGone = (values: string[] | undefined, all: Named[]) =>
            values !== undefined && values.length > 0 && !values.some(value => all.some(({ id }) => id === value));
        return isGone(status, places.statuses) || isGone(labels, places.labels) || isGone(assignees, places.assignees);
    });

/** What the stored document needs to run and is not there any more. */
export function missingPlace(document: AutomationDocument, places: SpacePlaces): keyof typeof PLACE_TEXT | undefined {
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
