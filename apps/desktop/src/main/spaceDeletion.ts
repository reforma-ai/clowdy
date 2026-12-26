import * as m from '@clowdy/i18n/messages';
import { ROUTES } from '@clowdy/protocol';

import { prepareSpaceFolderRemoval } from './trashSpaceFolders';

import type { ProjectInfo } from '@clowdy/protocol';
import type { BackendsBridge } from '../shared/backends';
import type { SpaceDeletion, SpaceDeletionChoice, SpaceDeletionResult } from '../shared/spaceFolders';
import type { PreparedRemoval } from './spaceFolderRemovalDialog';

/** How long the daemon may take to see that the account no longer has the Space. It finds out by itself later. */
const VERIFY_LINKS_TIMEOUT = 5_000;

function parseCloud(value: unknown): SpaceDeletion['cloud'] {
    if (value === undefined) return undefined;
    const { connectionId, spaceId } = (value ?? {}) as Record<string, unknown>;
    if (typeof connectionId !== 'string' || typeof spaceId !== 'string' || !connectionId || !spaceId) {
        throw new Error('Invalid space deletion');
    }
    return { connectionId, spaceId };
}

/**
 * Prepares the deletion of a Space for its confirmation. The account goes first, for everyone, and then what the person chose of this computer. Everything that can be
 * refused here is checked before the account is touched. When this computer still fails after it, the reply says so, and confirming again goes on with this computer alone.
 */
export async function prepareSpaceDeletion(
    input: unknown,
    daemon: { url: string; token: string },
    moveToTrash: (path: string) => Promise<void>,
    appData: string,
    backends: Pick<BackendsBridge, 'request'> | undefined,
    request = fetch
): Promise<PreparedRemoval<SpaceDeletionResult>> {
    const cloud = parseCloud((input as { cloud?: unknown } | null)?.cloud);
    const removal = await prepareSpaceFolderRemoval(
        { ...(input as object), type: 'delete' },
        daemon,
        moveToTrash,
        appData,
        request
    );
    const { projectId } = input as SpaceDeletion;
    const call = (route: string, method: 'GET' | 'POST', timeout: number) =>
        request(new URL(route, daemon.url), {
            method,
            headers: { authorization: `Bearer ${daemon.token}`, 'content-type': 'application/json' },
            redirect: 'error',
            signal: AbortSignal.timeout(timeout),
        });
    const isBusy = async () => {
        const response = await call(`${ROUTES.projectsInfo}?project=${encodeURIComponent(projectId)}`, 'GET', 20_000);
        if (!response.ok) throw new Error(m.desktop_settings_trash_verify_failed());
        const info = (await response.json()) as ProjectInfo[];
        return info.some(project => project.projectId === projectId && project.activeRuns > 0);
    };

    let isCloudDeleted = false;
    // An answer that got lost may have been a yes, so a Space that is gone at the next try was deleted by this one.
    let isAnswerLost = false;
    const releaseFromCloud = async () => {
        if (!cloud || isCloudDeleted) return;
        const answer = await backends
            ?.request({
                connectionId: cloud.connectionId,
                method: 'DELETE',
                path: `/v1/spaces/${encodeURIComponent(cloud.spaceId)}`,
            })
            .catch(() => undefined);
        const isGone = answer?.status === 404;
        if (!answer?.ok && !(isGone && isAnswerLost)) {
            if (!answer?.status) isAnswerLost = true;
            throw new Error(isGone ? m.desktop_space_delete_unknown() : m.desktop_space_delete_failed());
        }
        isCloudDeleted = true;
        await call(ROUTES.backendWorkerLinksVerify, 'POST', VERIFY_LINKS_TIMEOUT).catch(() => undefined);
    };
    const resultOf = (local?: { notTrashed: string[] }): SpaceDeletionResult => ({
        cloudDeleted: isCloudDeleted,
        localDeleted: local !== undefined,
        notTrashed: local?.notTrashed ?? [],
    });
    return {
        model: {
            type: 'delete',
            title: m.desktop_space_delete_title({ name: removal.name }),
            name: removal.name,
            inCloud: cloud !== undefined,
            isBusy: await isBusy(),
            home: removal.home,
            folders: removal.folders,
        },
        apply: async ({ local, trash }: SpaceDeletionChoice) => {
            if (!local) {
                if (!cloud) throw new Error('Invalid space deletion');
                await releaseFromCloud();
                return { reply: { ok: true }, result: resultOf() };
            }
            let error: unknown;
            try {
                const applied = await removal.apply(trash, async () => {
                    if (await isBusy()) throw new Error(m.desktop_space_agents_working());
                    await releaseFromCloud();
                });
                if (applied.result.ok) return { reply: { ok: true }, result: resultOf(applied) };
                error = applied.result.error;
            } catch (failure) {
                // Nothing is deleted yet: the refusal is of the whole request.
                if (!isCloudDeleted) throw failure;
                error = failure instanceof Error ? failure.message : String(failure);
            }
            return {
                reply: { ok: false, error, cloudDeleted: isCloudDeleted },
                result: isCloudDeleted ? resultOf() : undefined,
            };
        },
    };
}
