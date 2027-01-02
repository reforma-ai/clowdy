import { MAX_AUTOMATION_ANSWER_BYTES } from '@clowdy/protocol';

import { queryOne } from '../database';
import { BackendError } from '../errors';
import { readSpaceFolders } from '../tasks/folders';
import { type AutomationActor, type AutomationConnection, automationActor } from './access';
import { readAnswer } from './answer';

import type { AutomationGitAccess, AutopilotPolicy, ChatMode, Command } from '@clowdy/protocol';
import type { BackendStore } from '../store';
import type { BackendDaemonTunnel } from '../workspace/tunnel';
import type { GitFolder, OrganizationGit } from './organizationGit';

type ChatCreate = Extract<Command, { type: 'chat.create' }>;

export interface AutomationStartInput {
    machineId: string;
    spaceId: string;
    /** Names this start. A start repeated with the same ID, after a lost answer for one, makes one chat and sends one message. */
    startId: string;
    prompt: string;
    title?: string;
    /** The folder of the Space to work in, by its ID in Cloud. The first one when it is not named. */
    folderId?: string;
    /** A new worktree, which is the default for a folder with a repository, or the folder itself on a branch: members of the Space then see no changes. */
    workspace?: Extract<NonNullable<ChatCreate['workspace']>, { mode: 'new' | 'main' }>;
    mode?: ChatMode;
    autopilotPolicy?: AutopilotPolicy;
    engine?: ChatCreate['engine'];
    model?: ChatCreate['model'];
    effort?: ChatCreate['effort'];
    fast?: boolean;
}

export interface AutomationStarted {
    actor: AutomationActor;
    /** The chat on the device, and the device's project for the Space. */
    chatId: string;
    projectId: string;
    /** Absent when the message waits in the queue. */
    runId?: string;
}

/** Makes sure the device has the Space with its folders, cloned when they are not there. Answers the device's own IDs for it. */
export async function prepareSpace(
    store: BackendStore,
    tunnel: BackendDaemonTunnel,
    withEnsureLock: <T>(key: string, work: () => Promise<T>) => Promise<T>,
    organizationGit: OrganizationGit,
    machineId: string,
    spaceId: string,
    folderId?: string,
    /** Code of that folder beside its branches, which the work is about. */
    ref?: string
): Promise<{ projectId: string; folder?: string; git?: AutomationGitAccess }> {
    const connection: AutomationConnection = { spaceId };
    const { ensured, spaceFolder, git } = await withEnsureLock(`${machineId}\0${spaceId}`, async () => {
        const { space, folders, personal } = await store.db.read(async tx => {
            const actor = await automationActor(tx, store, machineId, spaceId);
            const space = await queryOne<{ name: string }>(tx, 'SELECT name FROM spaces WHERE id=$1', [spaceId]);
            const personal = await tx.one('SELECT 1 FROM personal_spaces WHERE "spaceId"=$1 AND "userId"=$2', [
                spaceId,
                actor.userId,
            ]);
            return {
                space: space!,
                folders: (await readSpaceFolders(tx, spaceId)).map(({ id, name, git }) => ({ id, name, git })),
                personal: Boolean(personal),
            };
        });
        const spaceFolder = folderId === undefined ? folders[0] : folders.find(({ id }) => id === folderId);
        if (folderId !== undefined && !spaceFolder) throw new BackendError('not_found', 'Space folder not found');
        const ensure = async (folders: GitFolder[]) => {
            const through = await organizationGit.prepare(machineId, spaceId, folders, spaceFolder?.id, ref);
            try {
                const ensured = await tunnel.ensureSpace(connection, machineId, {
                    spaceId,
                    spaceName: space.name,
                    folders,
                    personal,
                    ...(through.folders.length > 0 && {
                        gitIdentities: Object.fromEntries(through.folders.map(id => [id, 'team' as const])),
                    }),
                });
                return { ensured, git: through.git };
            } catch (error) {
                throw through.refused ?? error;
            }
        };
        const { ensured, git } = await ensure(folders)
            .catch(error => {
                // A clone that was there may have been deleted since.
                if (!organizationGit.forget(machineId)) throw error;
                return ensure(folders);
            })
            .catch(error => {
                // A folder the work is not in does not hold it up.
                if (!spaceFolder || folders.length < 2) throw error;
                return ensure([spaceFolder]);
            });
        return { ensured, spaceFolder, git };
    });
    const folder = ensured.folders.find(({ backendFolderId }) => backendFolderId === spaceFolder?.id);
    if (spaceFolder && !folder) throw new BackendError('conflict', 'The device has no such folder');
    return {
        projectId: ensured.projectId,
        ...(folder && { folder: folder.id }),
        ...(git && { git }),
    };
}

/**
 * Prepares the Space on the device (its folders, cloned when they are not there) and starts one chat there as the account `automationActor` names. Access is decided
 * here and again by every request on the way, so a start that waited for a clone does not outlive it. A start that failed can be repeated with its ID: it goes on in
 * the chat that was made. An ID belongs to one Space, and the device refuses it for another.
 */
export async function startAutomationChat(
    store: BackendStore,
    tunnel: BackendDaemonTunnel,
    withEnsureLock: <T>(key: string, work: () => Promise<T>) => Promise<T>,
    organizationGit: OrganizationGit,
    input: AutomationStartInput
): Promise<AutomationStarted> {
    const { machineId, spaceId, startId, prompt, ...chat } = input;
    const connection: AutomationConnection = { spaceId };
    const { projectId, folder, git } = await prepareSpace(
        store,
        tunnel,
        withEnsureLock,
        organizationGit,
        machineId,
        spaceId,
        chat.folderId
    );
    const created = (await command(tunnel, connection, machineId, {
        ...chat,
        requestId: `${startId}:create`,
        type: 'chat.create',
        projectId,
        folderId: folder,
        workspace: chat.workspace ?? (git ? { mode: 'new' } : undefined),
    })) as { chat: { id: string } };
    const chatId = created.chat.id;
    const sent = (await command(tunnel, connection, machineId, {
        requestId: `${startId}:send`,
        type: 'chat.send',
        chatId,
        text: prompt,
    })) as { runId?: string };
    const actor = await store.db.read(tx => automationActor(tx, store, machineId, spaceId));
    return { actor, chatId, projectId, ...(sent.runId && { runId: sent.runId }) };
}

/** One command of Cloud itself. The device's own words may name its paths, so a refusal carries only the code. */
async function command(
    tunnel: BackendDaemonTunnel,
    connection: AutomationConnection,
    machineId: string,
    body: Command
): Promise<unknown> {
    const response = await tunnel.request(
        connection,
        machineId,
        new Request('http://cloud/v1/commands', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
        }),
        'commands',
        '',
        () => {}
    );
    const answer = (await readAnswer(response, MAX_AUTOMATION_ANSWER_BYTES.command)) as
        | { ok?: boolean; data?: unknown; error?: { code?: unknown } | string }
        | undefined;
    if (response.ok && answer?.ok) return answer.data;
    const code = typeof answer?.error === 'object' ? answer.error?.code : answer?.error;
    const known = typeof code === 'string' && /^[a-z_]{1,40}$/.test(code) ? code : String(response.status);
    throw new BackendError('conflict', `The device did not start the chat (${known})`);
}
