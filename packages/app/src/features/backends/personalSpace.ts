import { reaction } from 'mobx';

import { pairThisComputer } from './backendActions';
import { isTransientFailure } from './backendOutbox';
import { accountOf, BackendRequestError, type Backends } from './backendsStore';
import { isConnected } from './backendsView';

import type { BackendBrowserDirectory, BackendSpace, BackendTeam, Project } from '@clowdy/protocol';
import type { BackendConnection } from '../../bridge/backends';

const FIRST_RETRY_MS = 5000;
const LAST_RETRY_MS = 5 * 60_000;

/** The organization of the account's own; `undefined` on a server that gives its members none. */
async function personalOrganization(backends: Backends, connection: BackendConnection): Promise<string | undefined> {
    try {
        const directory = await backends.request<BackendBrowserDirectory>(connection.id, 'GET', '/v1/directory');

        if (directory.personalOrganizationId) return directory.personalOrganizationId;
    } catch (error) {
        // A server older than the directory.
        if (!(error instanceof BackendRequestError && error.status === 404)) throw error;
    }

    const teams = await backends.request<BackendTeam[]>(connection.id, 'GET', '/v1/teams');

    return teams.find(team => team.name === 'Personal' && team.role !== 'member')?.id;
}

/** Whether the personal project already works with another account that is still signed in: it stays there. */
function isKeptElsewhere(backends: Backends, projectId: string, connection: BackendConnection): boolean {
    const link = backends.linkOf(projectId);

    if (!link || link.backendId === connection.backendId) return false;

    const other = backends.connectionOfBackend(link.backendId);

    return accountOf(other) !== undefined && other?.status !== 'signedOut' && other?.status !== 'unauthorized';
}

async function ensurePersonalSpace(
    backends: Backends,
    connection: BackendConnection,
    project: Pick<Project, 'id' | 'name'>
): Promise<'linked' | 'kept' | 'no-org'> {
    const { backendId } = connection;
    const { transport } = backends;

    if (!backendId || !transport) throw new Error('The backend is not connected');

    const isCurrent = () => {
        const current = backends.connectionOf(connection.id);

        return (
            current !== undefined &&
            isConnected(current) &&
            current.backendId === backendId &&
            current.user?.id === connection.user?.id
        );
    };

    await pairThisComputer(backends, connection);

    if (!isCurrent() || isKeptElsewhere(backends, project.id, connection)) return 'kept';

    const teamId = await personalOrganization(backends, connection);

    if (!isCurrent()) return 'kept';
    if (!teamId) return 'no-org';

    const space = await backends.request<BackendSpace>(connection.id, 'POST', '/v1/spaces', {
        teamId,
        name: project.name,
        personal: true,
    });
    const link = backends.linkOf(project.id);

    if (!isCurrent() || (link?.backendId === backendId && link.spaceId === space.id)) return 'kept';

    await transport.linkProjectToBackend(project.id, { backendId, spaceId: space.id });
    await backends.refreshWorker();

    return 'linked';
}

/**
 * Makes this computer a machine of the backend, and the backend's Personal Space of the account the one the daemon's personal project works with. Safe to repeat:
 * the backend answers the Space it already has. Answers whether the project was linked now.
 */
export async function setUpPersonalSpace(
    backends: Backends,
    connection: BackendConnection,
    project: Pick<Project, 'id' | 'name'>
): Promise<boolean> {
    return (await ensurePersonalSpace(backends, connection, project)) === 'linked';
}

/**
 * Sets up the Personal Space when an account signs in (or switches back from another account), and tries again while it fails. `onLinked` runs after the project got its link;
 * `onFailure` once for an account attempt, when the backend refuses rather than is away. Returns the function that stops it.
 */
export function watchPersonalSpace(
    backends: Backends,
    personalProject: () => Project | undefined,
    { onLinked, onFailure }: { onLinked: (project: Project) => void; onFailure: (error: unknown) => void }
): () => void {
    let settledKey = '';
    const told = new Set<string>();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let current = '';

    const run = async (key: string, attempt = 0): Promise<void> => {
        const connection = backends.activeRemote;
        const project = personalProject();

        if (!connection || !project || settledKey === key) return;

        try {
            const outcome = await ensurePersonalSpace(backends, connection, project);

            if (current !== key) return;

            if (outcome === 'no-org') {
                timer = setTimeout(
                    () => void run(key, attempt + 1),
                    Math.min(FIRST_RETRY_MS * 2 ** attempt, LAST_RETRY_MS)
                );
                return;
            }

            settledKey = key;

            if (outcome === 'linked') onLinked(project);
        } catch (error) {
            if (current !== key) return;

            if (!told.has(key) && !(error instanceof BackendRequestError && isTransientFailure(error))) {
                told.add(key);
                onFailure(error);
            }

            timer = setTimeout(
                () => void run(key, attempt + 1),
                Math.min(FIRST_RETRY_MS * 2 ** attempt, LAST_RETRY_MS)
            );
        }
    };

    const stop = reaction(
        () => {
            const connection = backends.activeRemote;
            const project = personalProject();

            return connection && isConnected(connection) && connection.user && !connection.ssh && project
                ? backends.workerStatus === 'ready'
                    ? JSON.stringify([connection.id, connection.backendId, connection.user.id, project.id])
                    : ''
                : '';
        },
        key => {
            clearTimeout(timer);
            current = key;
            if (key !== settledKey) settledKey = '';

            if (key) void run(key);
        },
        { fireImmediately: true }
    );

    return () => {
        stop();
        clearTimeout(timer);
        current = '';
    };
}
