import { Modal, useModalContext } from '@clowdy/components/Modal';
import { Z_INDEX } from '@clowdy/components/modals';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';

import { PlaceTransportProvider } from '../../../daemon/usePlaceTransport';
import { displayError } from '../../../shared/i18nDaemon';
import { SpaceDeletionForm, type SpaceDeletionFormProps } from '../../../shared/SpaceDeletionForm';
import { expectedFoldersOf } from './projectActions';

import type { Project, ProjectInfo } from '@clowdy/protocol';
import type { SpaceDeletionResult } from '../../../bridge/spaceFolders';
import type { RootStore } from '../../../stores';
import type { SpaceAdmin } from './useSpaceAdmin';

/**
 * Asks before deleting the Space, and deletes it: from the account for everyone when `admin` is given, and from this device when it is there and the person wants it. The
 * desktop asks in a window of its own, which can also move the folders to Trash.
 */
export async function deleteSpace(
    root: RootStore,
    project: Project,
    { admin, info }: { admin?: SpaceAdmin; info?: ProjectInfo }
): Promise<void> {
    const isHere = root.projects.some(candidate => candidate.id === project.id);
    let result: SpaceDeletionResult | { canceled: true };

    try {
        const binding = isHere ? root.workspaceBindingFor(project.id) : undefined;
        const confirmHere =
            binding && (binding.capabilities?.localFilesystem ?? binding.isLocal)
                ? window.desktop?.confirmSpaceDeletion
                : undefined;
        result = confirmHere
            ? await confirmHere({
                  projectId: project.id,
                  expectedFolders: expectedFoldersOf(project),
                  ...(admin && { cloud: admin.cloud }),
              })
            : await confirmInPage(root, project, isHere, admin, info);
    } catch (error) {
        toast.error({ message: displayError(error) });
        return;
    }

    // Also after a refusal: it may be of a Space that is already gone.
    admin?.reload();
    if ('canceled' in result) return;

    const { cloudDeleted, localDeleted, notTrashed } = result;
    // This computer asks every account it is linked to, and one that is away would hold the page.
    if (cloudDeleted) void root.backends?.verifyLinks();
    root.ui.setSettingsProject(null);

    if (notTrashed.length > 0) {
        toast.error({ message: m.desktop_settings_trash_deleted_space_failed({ paths: notTrashed.join(', ') }) });
    } else if (isHere && !localDeleted) {
        toast.success({
            message: m.desktop_space_deleted_kept_here({ name: project.name }),
            action: { label: m.desktop_space_hide_here(), onPress: () => root.setSpaceHidden(project, true) },
        });
    } else {
        toast.success({ message: m.desktop_space_deleted({ name: project.name }) });
    }
}

/** Refuses while agents work, or when the Space's computer does not answer, before the account is touched. */
async function assertIdle(root: RootStore, { id }: Project): Promise<void> {
    const info = await root.workspaceBindingFor(id).transport.getProjectsInfo();
    if (info.some(({ projectId, activeRuns }) => projectId === id && activeRuns > 0)) {
        throw new Error(m.desktop_space_agents_working());
    }
}

/** The same confirmation as a dialog of the page, where folders cannot go to Trash: the web app, and a Space on another computer. */
function confirmInPage(
    root: RootStore,
    project: Project,
    isHere: boolean,
    admin: SpaceAdmin | undefined,
    info: ProjectInfo | undefined
): Promise<SpaceDeletionResult | { canceled: true }> {
    return new Promise(resolve => {
        let cloudDeleted = false;
        let localDeleted = false;
        const onDelete: SpaceDeletionFormProps['onDelete'] = async ({ local }) => {
            if (admin && !cloudDeleted) {
                if (local) await assertIdle(root, project);
                await admin.deleteFromCloud();
                cloudDeleted = true;
            }
            if (local) {
                const { ok, ...answer } = await root.command({
                    type: 'project.delete',
                    projectId: project.id,
                    expectedFolders: expectedFoldersOf(project),
                });
                if (!ok) return { ok, error: 'error' in answer ? answer.error : undefined, cloudDeleted };
                localDeleted = true;
            }
            return { ok: true };
        };
        const finish = () =>
            resolve(cloudDeleted || localDeleted ? { cloudDeleted, localDeleted, notTrashed: [] } : { canceled: true });
        const form = (
            <DeletionDialog
                name={project.name}
                inCloud={admin !== undefined}
                isHere={isHere}
                isBusy={(info?.activeRuns ?? 0) > 0}
                folders={isHere ? project.folders.map(({ path }) => ({ path, worktrees: [], canTrash: false })) : []}
                onDelete={onDelete}
            />
        );

        Modal.create({
            width: 420,
            shadow: true,
            clickOut: true,
            closeOnEscape: true,
            closeButton: false,
            role: 'alertdialog',
            zIndex: Z_INDEX.confirm,
            // Leaving says it at once, before the dialog has faded away.
            onCancel: finish,
            onClose: finish,
            component: isHere ? (
                <PlaceTransportProvider value={root.workspaceBindingFor(project.id).transport}>
                    {form}
                </PlaceTransportProvider>
            ) : (
                form
            ),
        });
    });
}

function DeletionDialog({ onDelete, ...props }: Omit<SpaceDeletionFormProps, 'onClose'>) {
    const { modal } = useModalContext();

    return (
        <SpaceDeletionForm
            {...props}
            onDelete={async choice => {
                // Closed now, it would leave the deletion running with nothing on screen to say how it ends.
                modal.setDismissable(false);
                try {
                    return await onDelete(choice);
                } finally {
                    modal.setDismissable(true);
                }
            }}
            onClose={() => modal.cancel()}
        />
    );
}
