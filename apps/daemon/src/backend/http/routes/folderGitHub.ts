import { type BackendFolderGitHub, GITHUB_ACCESS_LEVELS } from '@clowdy/protocol';

import { isGitHubComRemote, parseRemote } from '../../../git/githubRemote';
import { permits } from '../../automationDevices/organizationGit';
import { databaseNumber, queryAll, queryOne } from '../../database';
import { BackendError } from '../../errors';
import { readSpaceFolders } from '../../tasks/folders';
import { decodeSegment } from '../validation';

import type { BackendRouteServices } from './types';

const ROUTE = /^\/v1\/spaces\/([^/]+)\/folders\/([^/]+)\/github$/;

/**
 * What a grant for the repository of a folder needs, or why the GitHub connection of the Organization cannot have it. Only for an administrator of a team Organization and only
 * for a folder of the Space, so nobody learns here what else an installation covers. GitHub is asked, so it is served outside the transaction the other routes run in.
 */
export async function handleFolderGitHub(
    { store, githubIssuer }: BackendRouteServices,
    request: Request,
    url: URL,
    token: string
): Promise<Response | undefined> {
    const match = ROUTE.exec(url.pathname);
    if (!match || request.method !== 'GET') return undefined;
    const [spaceId, folderId] = [decodeSegment(match[1]!), decodeSegment(match[2]!)];
    const { repository, installationIds } = await store.db.read(async tx => {
        const actor = await store.authenticate(tx, token);
        const { space } = await store.spaceFor(tx, actor, spaceId);
        if (actor.kind !== 'client' || !(await store.access.isAdmin(tx, space.teamId, actor.userId)))
            throw new BackendError('forbidden');
        const gitUrl = (await readSpaceFolders(tx, spaceId)).find(({ id }) => id === folderId)?.git?.url;
        const remote = gitUrl && isGitHubComRemote(gitUrl) ? parseRemote(gitUrl) : undefined;
        // In a Personal organization automations use the Git of the person's own device.
        if (!remote || (await queryOne(tx, 'SELECT 1 FROM personal_organizations WHERE "teamId"=$1', [space.teamId])))
            throw new BackendError('not_found');
        const bound = await queryAll<{ installationId: number | bigint }>(
            tx,
            'SELECT "installationId" FROM github_installations WHERE "teamId"=$1',
            [space.teamId]
        );
        return {
            repository: `${remote.owner}/${remote.name}`.toLowerCase(),
            installationIds: bound.map(({ installationId }) => databaseNumber(installationId)),
        };
    });
    const answer = async (): Promise<BackendFolderGitHub> => {
        if (!githubIssuer?.find) return { repository, reason: 'not_configured' };
        if (installationIds.length === 0) return { repository, reason: 'not_bound' };
        const found = await githubIssuer.find({ repository, installationIds });
        if ('problem' in found) {
            const { problem } = found;
            const isTold = problem === 'not_configured' || problem === 'not_installed' || problem === 'not_covered';
            return { repository, reason: isTold ? problem : 'unavailable' };
        }
        const { installationId, repositoryId, permissions } = found;
        const operations = GITHUB_ACCESS_LEVELS.merge.filter(operation => permits(permissions, operation));
        return { repository, installationId, repositoryId, operations };
    };
    return Response.json(await answer());
}
