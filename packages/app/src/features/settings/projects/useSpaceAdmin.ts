import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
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

/** What an administrator of the Space's organization may change about it. Every action says on its own why it failed and resolves to whether it worked. */
export interface SpaceAdmin {
    /** The organizations the user administers: where the Space can move. */
    organizations: readonly BackendBrowserOrganization[];
    pending: boolean;
    update: (change: SpaceChange) => Promise<boolean>;
    uploadIcon: (file: File) => Promise<boolean>;
    resetIcon: () => Promise<boolean>;
    /** Deletes the Space for everyone and goes back to the list. Rejects with why it could not, for the dialog that asked. */
    remove: () => Promise<void>;
}

/** The administrator's side of a cloud Space, or `undefined` for a member and for a Space of another account than the one the directory is of. */
export function useSpaceAdmin(
    choice: SharedSpace | undefined,
    directory: BackendBrowserDirectory | undefined,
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
        remove: async () => {
            const project = root.projects.find(({ id }) => {
                const link = backends.linkOf(id);
                return link?.backendId === connection.backendId && link?.spaceId === space.id;
            });
            try {
                await webAuth.request('spaces/delete', { spaceId: space.id });
            } catch (error) {
                const status = webAuth.statusOfError?.(error);
                if (status === 401) webAuth.onAccountChange();
                reload(true);
                throw new Error(status === 404 ? m.desktop_space_delete_unknown() : m.desktop_space_delete_failed());
            }
            // This computer asks every backend it is linked to, and one that is away would hold the dialog.
            void backends.verifyLinks();
            root.ui.setSettingsProject(null);
            reload(true);
            toast.success({
                message: project
                    ? m.desktop_space_deleted_kept_here({ name: space.name })
                    : m.desktop_space_deleted({ name: space.name }),
                ...(project && {
                    action: { label: m.desktop_space_hide_here(), onPress: () => root.setSpaceHidden(project, true) },
                }),
            });
        },
    };
}
