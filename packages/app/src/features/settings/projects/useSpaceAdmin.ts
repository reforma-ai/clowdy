import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { runInAction } from 'mobx';
import { useState } from 'react';

import { useRootStore } from '../../../stores';
import { keyOf } from '../../backends/sharedSpaceDirectory';
import { dataUrlToBinary } from './spaceIconCodec';
import { MAX_ICON_SOURCE_BYTES, squareIcon } from './squareIcon';

import type { BackendBrowserDirectory, BackendBrowserOrganization } from '@clowdy/protocol';
import type { SharedSpace } from '../../backends/sharedSpaceDirectory';

export interface SpaceChange {
    name?: string;
    targetTeamId?: string;
}

export interface CreateOrganizationAndMoveResult {
    ok: boolean;
    createdOrganizationId?: string;
}

/** What an administrator of the Space's organization may change about it. Every action says on its own why it failed and resolves to whether it worked. */
export interface SpaceAdmin {
    /** The organizations the user administers: where the Space can move. */
    organizations: readonly BackendBrowserOrganization[];
    canCreateOrganization: boolean;
    pending: boolean;
    update: (change: SpaceChange) => Promise<boolean>;
    createOrganizationAndMove: (
        name: string,
        existingOrganizationId?: string
    ) => Promise<CreateOrganizationAndMoveResult>;
    uploadIcon: (file: File) => Promise<boolean>;
    resetIcon: () => Promise<boolean>;
    /** Where the Space is kept, for the desktop, which deletes it there by itself. */
    cloud: { connectionId: string; spaceId: string };
    /** Deletes the Space for everyone. Rejects with why it could not, for the dialog that asked. */
    deleteFromCloud: () => Promise<void>;
    /** Reads again what the account has. */
    reload: () => void;
}

/** The administrator's side of a cloud Space, or `undefined` for a member and for a Space of another account than the one the directory is of. */
export function useSpaceAdmin(
    choice: SharedSpace | undefined,
    directory: Pick<BackendBrowserDirectory, 'organizations'> | undefined,
    reload: (syncSpaces?: boolean) => void
): SpaceAdmin | undefined {
    const root = useRootStore();
    const [pending, setPending] = useState(false);
    const { webAuth, backends } = root;

    if (
        !choice ||
        !webAuth ||
        !backends ||
        choice.connection.backendId !== webAuth.session.backendId ||
        (choice.connection.user?.id && choice.connection.user.id !== webAuth.session.userId) ||
        directory?.organizations.find(org => org.id === choice.space.teamId)?.role !== 'admin'
    )
        return undefined;

    const { connection, space } = choice;
    // An answer that got lost may have been a yes, so a Space that is gone at the next try was deleted by this one.
    let isAnswerLost = false;
    const iconPath = `/v1/spaces/${encodeURIComponent(space.id)}/icon`;

    // What is shown is read again also after a refusal: it was for a Space or an access that is no longer there.
    const run = async (action: () => Promise<unknown>, failed: string): Promise<boolean> => {
        if (pending) return false;
        setPending(true);
        try {
            await action();
            return true;
        } catch (error) {
            if (webAuth.statusOfError?.(error) === 401) webAuth.onAccountChange();
            toast.error({ message: failed });
            return false;
        } finally {
            setPending(false);
            reload(true);
        }
    };

    return {
        organizations: directory.organizations.filter(org => org.role === 'admin'),
        canCreateOrganization: Boolean(webAuth.capabilities.canCreateOrganization),
        pending,
        update: async change => {
            const saved = await run(
                () => webAuth.request('spaces/update', { teamId: space.teamId, spaceId: space.id, ...change }),
                m.desktop_space_update_failed()
            );
            // The page keeps the name it was opened with for a Space that is not listed.
            if (saved && change.name && root.ui.settingsProjectId === keyOf(choice))
                root.ui.setSettingsProject(root.ui.settingsProjectId, change.name);
            return saved;
        },
        createOrganizationAndMove: async (orgName, existingOrganizationId) => {
            const trimmed = orgName.trim();
            if ((!trimmed && !existingOrganizationId) || pending) return { ok: false };
            setPending(true);
            let created: BackendBrowserOrganization | undefined;
            let targetTeamId = existingOrganizationId;
            try {
                if (!targetTeamId) {
                    created = await webAuth.request<BackendBrowserOrganization>('organizations', { name: trimmed });
                    targetTeamId = created.id;
                }
                await webAuth.request('spaces/update', {
                    teamId: space.teamId,
                    spaceId: space.id,
                    targetTeamId,
                });
                await Promise.allSettled([backends.refresh(), root.refreshSharedSpaces(true)]);
                if (created && !root.organizations.some(org => org.id === created!.id)) {
                    runInAction(() => {
                        root.organizations = [...root.organizations, created!];
                    });
                }
                root.setActiveOrganization(targetTeamId);
                return { ok: true, createdOrganizationId: targetTeamId };
            } catch (error) {
                if (webAuth.statusOfError?.(error) === 401) webAuth.onAccountChange();
                toast.error({
                    message: error instanceof Error ? error.message : m.desktop_space_update_failed(),
                });
                return { ok: false, ...(targetTeamId && { createdOrganizationId: targetTeamId }) };
            } finally {
                setPending(false);
                reload(true);
            }
        },
        uploadIcon: async file => {
            if (file.size > MAX_ICON_SOURCE_BYTES) {
                toast.error({
                    message: m.desktop_project_icon_too_large({
                        file: file.name,
                        size: MAX_ICON_SOURCE_BYTES / 1024 / 1024,
                    }),
                });
                return false;
            }
            const binary = await squareIcon(file).then(dataUrlToBinary, () => undefined);
            if (!binary) {
                toast.error({ message: m.desktop_couldn_t_read_name_as_a_picture({ name: file.name }) });
                return false;
            }
            return run(
                () => backends.uploadBinary(connection.id, 'PUT', iconPath, binary),
                m.desktop_space_update_failed()
            );
        },
        resetIcon: () =>
            run(() => backends.request(connection.id, 'DELETE', iconPath), m.desktop_space_update_failed()),
        cloud: { connectionId: connection.id, spaceId: space.id },
        deleteFromCloud: async () => {
            try {
                await webAuth.request('spaces/delete', { spaceId: space.id });
            } catch (error) {
                const status = webAuth.statusOfError?.(error);
                if (status === 404 && isAnswerLost) return;
                if (!status) isAnswerLost = true;
                if (status === 401) webAuth.onAccountChange();
                reload(true);
                throw new Error(status === 404 ? m.desktop_space_delete_unknown() : m.desktop_space_delete_failed());
            }
        },
        reload: () => reload(true),
    };
}
