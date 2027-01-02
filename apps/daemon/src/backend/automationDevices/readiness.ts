import {
    AUTOMATION_ACCESS_REVISION,
    AUTOMATION_CHECKS,
    type AutomationCheck,
    type AutomationCheckId,
    type AutomationDevice,
    type AutomationDeviceReadiness,
    type AutomationDeviceReport,
    automationDeviceReportSchema,
    MAX_AUTOMATION_ANSWER_BYTES,
} from '@clowdy/protocol';

import { queryAll, queryOne } from '../database';
import { BackendError, TooManyTunnelRequests } from '../errors';
import { findActiveMachine } from '../machines/access';
import { readSpaceFolders } from '../tasks/folders';
import { type AutomationConnection, deviceOpenness } from './access';
import { readAnswer } from './answer';
import { checkOfAgents, no, unknown, YES } from './checks';

import type { AutomationReadinessRequest } from '@clowdy/protocol';
import type { BackendTransaction } from '../database';
import type { BackendStore } from '../store';
import type { BackendDaemonTunnel } from '../workspace/tunnel';
import type { OrganizationGit } from './organizationGit';

export interface AutomationReadinessInput {
    teamId: string;
    machineId: string;
    /** The Space the work is for. Without it nothing is said of a project. */
    spaceId?: string;
    /**
     * The folder the work is in, by its ID or name: the others then count for nothing. Empty for the first one, where an automation without a folder works. Without it all of them
     * have to be fine.
     */
    folder?: string;
    /** The agents to check. Without it, the ones the device itself would use. */
    agents?: string[];
}

const PARALLEL_DEVICES = 8;

interface Kept {
    report: AutomationDeviceReport;
    checkedAt: number;
}

/** The devices of an Organization, or those of the only member of a Personal one. */
export async function automationMachineIds(tx: BackendTransaction, store: BackendStore, teamId: string) {
    const personal = await queryOne<{ userId: string }>(
        tx,
        'SELECT "userId" FROM personal_organizations WHERE "teamId"=$1',
        [teamId]
    );
    const ids = personal
        ? (
              await queryAll<{ id: string }>(
                  tx,
                  'SELECT id FROM machines WHERE "ownerUserId"=$1 AND "revokedAt" IS NULL ORDER BY name, id',
                  [personal.userId]
              )
          ).map(({ id }) => id)
        : (await store.resourceAccess.listResourcesForTeam(tx, teamId, 'machine')).map(({ resourceId }) => resourceId);
    const active: string[] = [];
    for (const id of ids) if (await findActiveMachine(tx, id)) active.push(id);
    return active;
}

/** Runs the check of several devices, a few at a time. */
export async function readinessOfDevices(
    store: BackendStore,
    tunnel: BackendDaemonTunnel,
    organizationGit: OrganizationGit,
    inputs: AutomationReadinessInput[]
): Promise<AutomationDevice[]> {
    const devices: AutomationDevice[] = [];
    for (let at = 0; at < inputs.length; at += PARALLEL_DEVICES)
        devices.push(
            ...(await Promise.all(
                inputs
                    .slice(at, at + PARALLEL_DEVICES)
                    .map(input => readinessOfDevice(store, tunnel, organizationGit, input))
            ))
        );
    return devices;
}

/**
 * Whether a device can take the work of an Organization's automations now. What Cloud knows (the Organization, the connection) is decided here, and the
 * device is asked for the rest. A device that is away answers with what it said last. Who may ask is the caller's to check.
 */
export async function readinessOfDevice(
    store: BackendStore,
    tunnel: BackendDaemonTunnel,
    organizationGit: OrganizationGit,
    input: AutomationReadinessInput
): Promise<AutomationDevice> {
    const { teamId, machineId, spaceId, agents } = input;
    const known = await store.db.read(async tx => {
        const machine = await findActiveMachine(tx, machineId);
        if (!machine) throw new BackendError('not_found', 'Machine not found');
        const owner = await queryOne<{ name: string }>(tx, 'SELECT name FROM users WHERE id=$1', [machine.ownerUserId]);
        const openness = await deviceOpenness(tx, store, teamId, machine);
        let organization = openness.check;
        let space: AutomationReadinessRequest['space'];
        if (spaceId !== undefined) {
            const named = await queryOne(tx, 'SELECT 1 FROM spaces WHERE id=$1 AND "teamId"=$2', [spaceId, teamId]);
            if (!named) throw new BackendError('not_found', 'Space not found');
            if (openness.user && !(await store.access.canUseSpace(tx, spaceId, openness.user.userId)))
                organization = no('no_space_access', 'admin');
            space = {
                id: spaceId,
                folders: (await readSpaceFolders(tx, spaceId)).map(({ id, name, git }) => ({
                    id,
                    name,
                    git: git && { url: git.url },
                })),
            };
        }
        const grants = spaceId === undefined ? [] : await organizationGit.grants(tx, machineId, spaceId);
        return { machine, ownerName: owner?.name ?? '', organization, space, grants, kept: await readKept(tx, input) };
    });
    const { machine, organization, space } = known;

    const revision = tunnel.deviceRevision(machineId);
    const isOnline = revision !== undefined;
    let online = YES;
    if (!machine.controllerRequired) online = no('remote_off', 'owner');
    else if (!isOnline) online = no('offline', 'owner');
    else if (revision < AUTOMATION_ACCESS_REVISION) online = no('old_version', 'owner');

    let kept = organization.answer === 'yes' ? known.kept : undefined;
    if (organization.answer === 'yes' && online.answer === 'yes') {
        // Where the connection of the Organization works, the device has nothing of its own to check.
        await Promise.all(
            (space?.folders ?? []).map(async folder => {
                const access = await organizationGit.accessTo(known.grants, folder);
                if (access) folder.organization = access;
            })
        );
        const report = await ask(tunnel, input, space);
        // It was not asked at all, which says nothing about the device.
        if (report === 'no_place') online = unknown('not_checked', 'nobody');
        else if (report) {
            kept = { report: withConnection(report, space), checkedAt: Date.now() };
            // What was asked about other agents than the device's own says less than the last whole answer.
            if (!agents) await keep(store, input, kept);
        } else online = unknown('no_answer', 'owner');
    }

    return {
        machineId,
        name: machine.name,
        ownerName: known.ownerName,
        online: isOnline,
        readiness: readinessOf(
            organization,
            online,
            kept && forAgents(forFolder(kept, space?.folders, input.folder), agents),
            spaceId !== undefined
        ),
    };
}

function readinessOf(
    organization: AutomationCheck,
    online: AutomationCheck,
    kept: Kept | undefined,
    hasSpace: boolean
): AutomationDeviceReadiness {
    const answers: Record<AutomationCheckId, AutomationCheck | undefined> = {
        organization,
        online,
        agents: kept?.report.agents ?? unknown('not_checked', 'nobody'),
        project: hasSpace ? (kept?.report.project ?? unknown('not_checked', 'nobody')) : undefined,
        git: kept?.report.git ?? unknown('not_checked', 'nobody'),
    };
    const checks = AUTOMATION_CHECKS.flatMap(id => (answers[id] ? [{ id, ...answers[id] }] : []));
    return {
        ready: checks.every(check => check.answer === 'yes'),
        checks,
        agents: kept?.report.agentList ?? [],
        pullRequestAccounts: kept?.report.pullRequestAccounts ?? [],
        ...(kept && { checkedAt: kept.checkedAt }),
    };
}

/** The answer with what went through the connection when it was given, which says later whether the grants were taken back since. */
const withConnection = (
    report: AutomationDeviceReport,
    space: AutomationReadinessRequest['space']
): AutomationDeviceReport => ({
    ...report,
    ...(report.folders && {
        folders: report.folders.map(({ organization: _, ...answer }) => {
            const through = space?.folders.find(({ id }) => id === answer.id)?.organization;
            return {
                ...answer,
                ...(through && { organization: { push: through.push, pullRequests: through.pullRequests } }),
            };
        }),
    }),
});

/** An answer about all folders of the Space, read for the one the work is in. The device is always asked about all, so one answer serves every automation. */
function forFolder(
    kept: Kept,
    folders: readonly { id: string; name: string }[] | undefined,
    wanted: string | undefined
): Kept {
    const { folders: answers, ...report } = kept.report;
    if (wanted === undefined || !answers || !folders || folders.length === 0) return kept;
    const folder = wanted
        ? (folders.find(({ id }) => id === wanted) ?? folders.find(({ name }) => name.trim() === wanted.trim()))
        : folders[0];
    const answer = folder && answers.find(({ id }) => id === folder.id);
    const { project, git, account } = answer ?? {
        project: unknown('not_checked', 'nobody', folder?.name),
        git: unknown('not_checked', 'nobody', folder?.name),
    };
    return { ...kept, report: { ...report, project, git, pullRequestAccounts: account ? [account] : [] } };
}

/** An answer about all the device's agents, read for the ones that are asked about. An answer already about them stays as it is. */
function forAgents(kept: Kept, agents: string[] | undefined): Kept {
    if (!agents) return kept;
    const agentList = [...new Set(agents)].map(
        id =>
            kept.report.agentList.find(agent => agent.id === id) ?? {
                id,
                name: id,
                answer: 'unknown' as const,
                reason: 'not_checked' as const,
            }
    );
    return { ...kept, report: { ...kept.report, agents: checkOfAgents(agentList, true), agentList } };
}

/** The device's own answer, or none when it gave none that can be read. `no_place`: too much is being asked of it already. */
async function ask(
    tunnel: BackendDaemonTunnel,
    { teamId, machineId, spaceId, agents }: AutomationReadinessInput,
    space: AutomationReadinessRequest['space']
): Promise<AutomationDeviceReport | 'no_place' | undefined> {
    const connection: AutomationConnection = spaceId === undefined ? { teamId } : { spaceId };
    const body: AutomationReadinessRequest = { ...(space && { space }), ...(agents && { agents }) };
    try {
        const response = await tunnel.request(
            connection,
            machineId,
            new Request('http://cloud/v1/automations/readiness', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(body),
            }),
            'automations/readiness',
            '',
            () => {}
        );
        if (!response.ok) {
            await response.body?.cancel();
            return undefined;
        }
        const report = automationDeviceReportSchema.safeParse(
            await readAnswer(response, MAX_AUTOMATION_ANSWER_BYTES.readiness)
        );
        return report.success ? report.data : undefined;
    } catch (error) {
        return error instanceof TooManyTunnelRequests ? 'no_place' : undefined;
    }
}

const keyOf = ({ teamId, machineId, spaceId }: AutomationReadinessInput) => [teamId, machineId, spaceId ?? ''];

/** What a device said last of one folder. */
export async function keptForFolder(
    tx: BackendTransaction,
    input: { teamId: string; machineId: string; spaceId: string },
    folderId: string
): Promise<NonNullable<AutomationDeviceReport['folders']>[number] | undefined> {
    return (await readKept(tx, input))?.report.folders?.find(({ id }) => id === folderId);
}

async function readKept(tx: BackendTransaction, input: AutomationReadinessInput): Promise<Kept | undefined> {
    const row = await queryOne<{ report: string; checkedAt: number | bigint }>(
        tx,
        'SELECT report, "checkedAt" FROM automation_device_checks WHERE "teamId"=$1 AND "machineId"=$2 AND "spaceId"=$3',
        keyOf(input)
    );
    const report = row && automationDeviceReportSchema.safeParse(JSON.parse(row.report));
    return report?.success ? { report: report.data, checkedAt: Number(row!.checkedAt) } : undefined;
}

async function keep(store: BackendStore, input: AutomationReadinessInput, { report, checkedAt }: Kept): Promise<void> {
    await store.db.write(async tx => {
        // The Space may have been erased while the device was answering.
        if (input.spaceId !== undefined && !(await tx.one('SELECT 1 FROM spaces WHERE id=$1', [input.spaceId]))) return;
        await tx.execute(
            `INSERT INTO automation_device_checks ("teamId", "machineId", "spaceId", report, "checkedAt") VALUES ($1,$2,$3,$4,$5)
             ON CONFLICT ("teamId", "machineId", "spaceId") DO UPDATE SET report=excluded.report, "checkedAt"=excluded."checkedAt"`,
            [...keyOf(input), JSON.stringify(report), checkedAt]
        );
    });
}
