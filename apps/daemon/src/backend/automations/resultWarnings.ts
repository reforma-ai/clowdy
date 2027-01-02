import { AUTOMATION_REASON_TEXT, type AutomationDocument, type AutomationValidationIssue } from '@clowdy/protocol';

import { grantOfFolder } from '../automationDevices/organizationGit';
import { keptForFolder } from '../automationDevices/readiness';
import { queryAll, queryOne } from '../database';
import { readSpaceFolders } from '../tasks/folders';

import type { BackendGitHubGrant } from '@clowdy/protocol';
import type { BackendTransaction } from '../database';

/**
 * Whether what the work is to end with can be done where it runs, by the grants of today and what the device said last. It never stops a save: the device may change before the
 * next run, and every run is checked again. `document` names things by ID.
 */
export async function resultWarnings(
    tx: BackendTransaction,
    { teamId, spaceId }: { teamId: string; spaceId: string },
    { where = {}, work }: AutomationDocument
): Promise<AutomationValidationIssue[]> {
    const result = work?.result;
    if (result !== 'push' && result !== 'pull request' && result !== 'merge') return [];
    const warn = (code: string, message: string) => [{ path: 'work.result', code, message }];
    const folders = await readSpaceFolders(tx, spaceId);
    const folder = where.folder === undefined ? folders[0] : folders.find(({ id }) => id === where.folder);
    // A folder that is gone is a problem of its own.
    if (where.folder !== undefined && !folder) return [];
    if (!folder?.git) return warn('result_no_repository', 'The folder has no repository to push to');

    const isPersonal = await queryOne(tx, 'SELECT 1 FROM personal_organizations WHERE "teamId"=$1', [teamId]);
    const grants = isPersonal
        ? []
        : await queryAll<{ value: string }>(tx, 'SELECT value FROM github_grants WHERE "spaceId"=$1', [spaceId]);
    const allowed = grantOfFolder(
        grants.map(({ value }) => JSON.parse(value) as BackendGitHubGrant),
        folder
    )?.operations;
    // Once a repository is granted, it is merged with that access or not at all.
    if (result === 'merge' && allowed && !allowed.includes('merge_pull_request'))
        return warn(
            'result_merge_not_allowed',
            'The GitHub connection of the Organization is not allowed to merge in this repository'
        );

    const opens = result !== 'push';
    const isOrganizations = allowed?.includes('push') && (!opens || allowed.includes('create_pull_request'));
    const kept = where.device && (await keptForFolder(tx, { teamId, machineId: where.device, spaceId }, folder.id));
    if (!kept) return [];
    const { git, organization } = kept;
    // The device was not asked about its own accounts while the connection did this, so what it said then stands for nothing now.
    if (
        (organization?.push && !allowed?.includes('push')) ||
        (opens && organization?.pullRequests && !allowed?.includes('create_pull_request'))
    )
        return warn(
            'result_not_possible',
            'The GitHub connection of the Organization no longer allows this in this repository'
        );
    const isInTheWay =
        // What the device said of its own accounts counts for nothing where it does not use them.
        isOrganizations
            ? git.reason === 'connection_broken' || (opens && git.reason === 'connection_no_pull_requests')
            : git.reason.startsWith('pull_requests_')
              ? opens && (git.answer === 'no' || git.reason === 'pull_requests_unsupported')
              : git.answer === 'no';
    return isInTheWay
        ? warn(
              'result_not_possible',
              `The device could not do this when it was asked: ${AUTOMATION_REASON_TEXT[git.reason]}`
          )
        : [];
}
