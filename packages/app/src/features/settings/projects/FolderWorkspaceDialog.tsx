import { Alert, AlertDescription, AlertIcon } from '@clowdy/components/Alert';
import { Button } from '@clowdy/components/Button';
import { FormField } from '@clowdy/components/FormField';
import { Input } from '@clowdy/components/Input';
import { useModalContext } from '@clowdy/components/Modal';
import { DialogLayout, openFormDialog } from '@clowdy/components/modals';
import { Text } from '@clowdy/components/Text';
import { Textarea } from '@clowdy/components/Textarea';
import { GITHUB_URL } from '@clowdy/constants';
import * as m from '@clowdy/i18n/messages';
import { AttentionCircle } from '@clowdy/icons/14';
import { folderNames } from '@clowdy/protocol';
import { reaction } from 'mobx';
import { useEffect, useState, useSyncExternalStore } from 'react';

import { messageWithPart } from '../../../shared/messageWithPart';
import { RootStoreProvider } from '../../../stores';
import { refreshFolderGit } from '../../openWith';
import styles from './FolderWorkspaceDialog.module.css';
import { setFolderSettings } from './projectActions';
import { isWorkspaceSaved, type WorkspaceFields, workspaceFields, workspacePatch } from './projectView';

import type { FolderGit, FolderId, ProjectId } from '@clowdy/protocol';
import type { Transport } from '../../../daemon/transport';
import type { RootStore } from '../../../stores';

// The permalink also works from builds made before the guide reaches the release branch.
const WORKTREE_SETUP_GUIDE = `${GITHUB_URL}/blob/6bab7bc1442506d1c231813858b314465b632eeb/docs/worktree-setup.md`;

export interface FolderWorkspaceDialogProps {
    root: RootStore;
    /** The device whose folder it is. */
    transport: Transport;
    projectId: ProjectId;
    folderId: FolderId;
    /** The folder's short name among the project's folders, for the heading. */
    name: string;
    section: 'name' | 'worktree';
}

interface FolderDraftState {
    folderName: string;
    fields: WorkspaceFields;
    saving: boolean;
}

/** One draft and pending-save state for the lifetime of the modal. */
function createFolderDraft(initial: FolderDraftState) {
    let state = initial;
    const listeners = new Set<() => void>();

    return {
        getSnapshot: () => state,
        subscribe: (listener: () => void) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
        },
        update: (patch: Partial<FolderDraftState>) => {
            state = { ...state, ...patch };
            for (const listener of listeners) listener();
        },
    };
}

type FolderDraft = ReturnType<typeof createFolderDraft>;

/** Opens the settings of one folder. */
export function openFolderSettings(props: FolderWorkspaceDialogProps): void {
    const project = props.root.projectsFor(props.transport).find(({ id }) => id === props.projectId);
    const folder = project?.folders.find(folder => folder.id === props.folderId);
    const draft = createFolderDraft({
        folderName: folder?.settings?.name ?? '',
        fields: workspaceFields(folder?.settings),
        saving: false,
    });

    openFormDialog({
        width: props.section === 'name' ? 420 : 540,
        component: (
            <RootStoreProvider value={props.root}>
                <FolderWorkspaceForm {...props} draft={draft} />
            </RootStoreProvider>
        ),
    });
}

type FolderTabProps = FolderWorkspaceDialogProps & { draft: FolderDraft };

function FolderWorkspaceForm({ root, transport, projectId, folderId, name, section, draft }: FolderTabProps) {
    const { modal } = useModalContext();
    const project = root.projectsFor(transport).find(({ id }) => id === projectId);
    const naming = section === 'name';
    const folder = project?.folders.find(candidate => candidate.id === folderId);
    const defaultName =
        project &&
        folderNames(
            project.folders.map(candidate =>
                candidate.id === folderId
                    ? { ...candidate, settings: { ...candidate.settings, name: undefined } }
                    : candidate
            )
        )[project.folders.findIndex(candidate => candidate.id === folderId)];
    const { folderName, fields, saving: isPending } = useSyncExternalStore(draft.subscribe, draft.getSnapshot);
    const [git, setGit] = useState<FolderGit>();
    const change = (patch: Partial<WorkspaceFields>) =>
        draft.update({ fields: { ...draft.getSnapshot().fields, ...patch } });

    useEffect(
        () =>
            reaction(
                () => root.projectsFor(transport).some(({ id }) => id === projectId),
                present => {
                    if (!present) modal.cancel();
                },
                { fireImmediately: true }
            ),
        [root, transport, projectId, modal]
    );

    // What the repository has, for the placeholder and the note about a branch it lacks. A folder git cannot be asked about shows neither.
    useEffect(() => {
        if (naming) return;
        let current = true;

        transport.getFolderGit(projectId, folderId).then(
            answer => {
                if (current) setGit(answer);
            },
            () => undefined
        );

        return () => {
            current = false;
        };
    }, [transport, projectId, folderId, naming]);

    const saved = folder?.settings;
    const pendingChanges = naming ? folderName.trim() !== (saved?.name ?? '') : !isWorkspaceSaved(fields, saved);
    const canSubmit = folder !== undefined && !project?.personal && pendingChanges;
    // The daemon answers `defaultBranch` as the folder's base: with a base set that the repository has, it is that base, not the repository's own default.
    const detected = git?.isRepository ? git.defaultBranch : undefined;
    const typed = fields.baseBranch.trim();
    const lacksBranch =
        typed !== '' &&
        git?.isRepository === true &&
        !git.truncated &&
        !git.branches.some(branch => branch.name === typed);

    const submit = async () => {
        if (!canSubmit || draft.getSnapshot().saving) return;

        draft.update({ saving: true });

        const done = await setFolderSettings(
            root,
            transport,
            { id: projectId },
            { id: folderId },
            naming ? { name: folderName.trim() || null } : workspacePatch(fields)
        );

        draft.update({ saving: false });

        if (done) {
            if (!naming && typed !== (saved?.baseBranch ?? '')) refreshFolderGit(projectId, folderId);
            modal.cancel();
        }
    };

    return (
        <DialogLayout
            title={naming ? m.desktop_rename_name({ name }) : m.desktop_worktree_setup_for_name({ name })}
            description={naming ? undefined : m.desktop_configure_new_worktrees_created_from_this_folder()}
            onSubmit={() => void submit()}
            actions={
                // No Cancel: the window's close button, Escape and a click outside already close it.
                !project?.personal && (
                    <Button type="submit" color="contrast" fullWidth isDisabled={!canSubmit} isPending={isPending}>
                        {m.common_save()}
                    </Button>
                )
            }
        >
            {project?.personal ? (
                <Text color="secondary">
                    {m.desktop_settings_extra_folder_settings_are_unavailable_in_the_personal_space()}
                </Text>
            ) : (
                <>
                    {naming ? (
                        <FormField layout="vertical">
                            <FormField.Label>{m.desktop_settings_copy_folder_name()}</FormField.Label>
                            <FormField.Description>
                                {m.desktop_settings_extra_optional_name_shown_in_this_space()}
                            </FormField.Description>
                            <Input
                                type="text"
                                aria-label={m.desktop_settings_copy_folder_name()}
                                value={folderName}
                                onChange={folderName => draft.update({ folderName })}
                                placeholder={defaultName ?? name}
                                maxLength={100}
                                autoFocus
                            />
                        </FormField>
                    ) : (
                        <>
                            <FormField layout="vertical">
                                <FormField.Label>{m.desktop_settings_copy_base_branch()}</FormField.Label>
                                <FormField.Description>{m.desktop_workspace_inherit_base()}</FormField.Description>
                                <Input
                                    type="text"
                                    aria-label={m.desktop_settings_copy_base_branch()}
                                    value={fields.baseBranch}
                                    onChange={baseBranch => change({ baseBranch })}
                                    placeholder={
                                        detected && detected !== saved?.baseBranch
                                            ? detected
                                            : m.desktop_default_branch()
                                    }
                                />
                            </FormField>
                            {lacksBranch && (
                                <Text
                                    variant="sm"
                                    color="warning"
                                    role="status"
                                >{`The repository has no branch called ${typed}, so the default branch is used`}</Text>
                            )}

                            <FormField layout="vertical">
                                <FormField.Label>{m.desktop_settings_extra_files_to_copy()}</FormField.Label>
                                <FormField.Description>{m.desktop_workspace_one_path()}</FormField.Description>
                                <Textarea
                                    value={fields.files}
                                    onChange={files => change({ files })}
                                    placeholder=".env"
                                    rows={3}
                                    autoResize
                                    isResizable={false}
                                    textareaClassName={styles.code}
                                />
                            </FormField>

                            <FormField layout="vertical">
                                <FormField.Label>{m.desktop_settings_copy_command()}</FormField.Label>
                                <FormField.Description>{m.desktop_workspace_run_after_copy()}</FormField.Description>
                                <Textarea
                                    value={fields.command}
                                    onChange={command => change({ command })}
                                    placeholder="bun install"
                                    rows={3}
                                    autoResize
                                    isResizable={false}
                                    textareaClassName={styles.code}
                                />
                                <Text as="p" variant="sm" color="secondary" className={styles.configNote}>
                                    {messageWithPart(
                                        file => m.desktop_settings_workspace_share_setup({ file }),
                                        <code>.clowdy/config.json</code>
                                    )}{' '}
                                    <a href={WORKTREE_SETUP_GUIDE} target="_blank" rel="noreferrer">
                                        {m.desktop_workspace_read_guide()}
                                    </a>
                                </Text>
                            </FormField>

                            {git?.isRepository === false && (
                                <Alert color="warning" role="status">
                                    <AlertIcon>
                                        <AttentionCircle />
                                    </AlertIcon>
                                    <AlertDescription>{m.desktop_worktree_requires_git()}</AlertDescription>
                                </Alert>
                            )}
                        </>
                    )}
                    {folder === undefined && (
                        <Alert color="danger">
                            <AlertIcon>
                                <AttentionCircle />
                            </AlertIcon>
                            <AlertDescription>
                                {m.desktop_settings_extra_this_folder_is_no_longer_in_the_space()}
                            </AlertDescription>
                        </Alert>
                    )}
                </>
            )}
        </DialogLayout>
    );
}
