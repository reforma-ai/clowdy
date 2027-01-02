import { Box } from '@clowdy/components/Box';
import { Button } from '@clowdy/components/Button';
import { Checkbox } from '@clowdy/components/Checkbox';
import { FormField } from '@clowdy/components/FormField';
import { Input } from '@clowdy/components/Input';
import { useModalContext } from '@clowdy/components/Modal';
import { DialogLayout, openFormDialog } from '@clowdy/components/modals';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { DIFFERENT_REPOSITORY, repositoryIdentityOf } from '@clowdy/protocol';
import { useEffect, useRef, useState } from 'react';

import { tildePath } from '../../shared/displayPath';
import { reasonOf } from '../../shell/cloneJob';
import { isPortableGitUrl } from '../backends/spaceSync';
import styles from './EditFolderDialog.module.css';
import { FolderGitHubAccessField, useFolderGitHubAccess } from './FolderGitHubAccess';

import type { BackendFolder } from '@clowdy/protocol';
import type { SpaceFolderSetup } from './SpaceFolderSetup';

/** A folder of another Space of the organization that has the same repository. */
interface Twin {
    folder: BackendFolder;
    spaceName: string;
}

interface EditFolderDialogProps {
    name: string;
    defaultName: string;
    rename?: (name: string | null) => Promise<boolean>;
    path?: string;
    home?: string;
    browse?: () => Promise<string[]>;
    move?: (path: string, previousPath: string | undefined) => Promise<string>;
    reset?: (previousPath: string) => Promise<string>;
    pathBlocked?: string;
    repositoryUrl?: string;
    repository?: { setup: SpaceFolderSetup; folder: BackendFolder };
    /** Given to an administrator where automations can use the GitHub connection of the Organization. */
    gitHub?: { setup: SpaceFolderSetup; folder: BackendFolder };
}

export function openEditFolder(props: EditFolderDialogProps): void {
    openFormDialog({ width: 460, component: <EditFolderForm {...props} /> });
}

interface Search {
    twins: Twin[];
    /** The Spaces that did not answer: nothing is changed there, and the user is told. */
    unread: string[];
}

/** The folders of the organization's other Spaces with this repository. */
async function findTwins(setup: SpaceFolderSetup, url: string): Promise<Search> {
    const identity = repositoryIdentityOf(url);
    const search: Search = { twins: [], unread: [] };
    await Promise.all(
        setup.root.spacesBeside(setup).map(async space => {
            const folders = await setup.foldersOf(space.id).catch(() => undefined);
            if (!folders) search.unread.push(space.name);
            for (const folder of folders ?? [])
                if (folder.git && identity !== undefined && repositoryIdentityOf(folder.git.url) === identity)
                    search.twins.push({ folder, spaceName: space.name });
        })
    );
    return search;
}

function EditFolderForm({
    name: openedName,
    defaultName,
    rename,
    path: openedPath,
    home,
    browse,
    move,
    reset,
    pathBlocked,
    repositoryUrl = '',
    repository,
    gitHub,
}: EditFolderDialogProps) {
    const { modal } = useModalContext();
    const access = useFolderGitHubAccess(gitHub);
    const [name, setName] = useState(openedName || defaultName);
    const [savedName, setSavedName] = useState(openedName || defaultName);
    const [path, setPath] = useState(openedPath);
    const [savedPath, setSavedPath] = useState(openedPath);
    const [useDefault, setUseDefault] = useState(false);
    const [folder, setFolder] = useState(repository?.folder);
    const [typed, setTyped] = useState(repositoryUrl);
    const [search, setSearch] = useState<Search>();
    const [withTwins, setWithTwins] = useState(false);
    const [isBrowsing, setBrowsing] = useState(false);
    const [isPending, setPending] = useState(false);
    const saving = useRef(false);
    const [pathError, setPathError] = useState<string>();
    const [repositoryError, setRepositoryError] = useState<string>();
    const [saveError, setSaveError] = useState<string>();
    const [partlySaved, setPartlySaved] = useState(false);
    const setup = repository?.setup;
    const url = folder?.git?.url ?? repositoryUrl;
    const address = typed.trim();
    const nameChanged = Boolean(rename) && name.trim() !== savedName;
    const movePath = move && path !== undefined && path !== savedPath ? () => move(path, savedPath) : undefined;
    const resetPath = reset && useDefault && savedPath && !pathBlocked ? () => reset(savedPath) : undefined;
    const savePath = useDefault ? resetPath : movePath;
    const gitChanged = Boolean(setup && folder) && address !== url;
    const isValidAddress = isPortableGitUrl(address);
    // The access is for the repository at the saved address.
    const showsAccess = !access.isHidden && !gitChanged;
    const accessChanged = showsAccess && access.isChanged;
    const readsRelated = gitChanged && isValidAddress;
    const canSubmit =
        !isBrowsing &&
        (nameChanged || savePath || gitChanged || accessChanged) &&
        (!gitChanged || (isValidAddress && search !== undefined));
    const { twins, unread } = search ?? { twins: [], unread: [] };
    const spaceNames = [...new Set(twins.map(({ spaceName }) => spaceName))];

    useEffect(() => {
        if (!setup || !readsRelated) return;
        let current = true;
        setSearch(undefined);
        void findTwins(setup, url).then(found => {
            if (current) setSearch(found);
        });
        return () => {
            current = false;
        };
    }, [setup, url, readsRelated]);

    const pick = async () => {
        if (!browse || isPending || isBrowsing || pathBlocked) return;
        setBrowsing(true);
        try {
            const [picked, ...others] = await browse();
            if (others.length) setPathError(m.desktop_settings_folder_choose_one());
            else if (picked) {
                setUseDefault(false);
                setPath(picked);
                setPathError(undefined);
            }
        } catch (reason) {
            setPathError(reasonOf(reason).message);
        } finally {
            setBrowsing(false);
        }
    };

    const saveRepository = async (setup: SpaceFolderSetup, folder: BackendFolder): Promise<boolean> => {
        setRepositoryError(undefined);
        try {
            if (!setup.isCurrent()) throw new Error(m.desktop_settings_space_folders_reopen());
            await setup.changeRepository(folder, address);
        } catch (reason) {
            const now = (await setup.foldersOf(folder.spaceId).catch(() => undefined))?.find(
                ({ id }) => id === folder.id
            );
            const newUrl = now?.git?.url;
            if (newUrl && newUrl !== url) {
                setFolder(now);
                setSearch(undefined);
                setWithTwins(false);
                setRepositoryError(m.desktop_space_folders_repository_changed_meanwhile({ url: newUrl }));
            } else setRepositoryError(reasonOf(reason).message);
            return false;
        }
        const chosen = withTwins ? twins : [];
        const results = await Promise.allSettled(chosen.map(twin => setup.changeRepository(twin.folder, address)));
        const failed = chosen.filter((_, index) => results[index]!.status === 'rejected');
        if (failed.length) {
            toast.error({
                message: m.desktop_space_folders_repository_failed({
                    names: [...new Set(failed.map(({ spaceName }) => spaceName))].join(', '),
                }),
            });
        } else toast.success({ message: m.desktop_space_folders_repository_changed() });
        await setup.load();
        return true;
    };

    const submit = async () => {
        if (!canSubmit || saving.current) return;
        saving.current = true;
        setPending(true);
        setSaveError(undefined);
        modal.setDismissable(false);
        let complete = false;
        let applied = false;
        try {
            if (savePath) {
                setPathError(undefined);
                try {
                    const moved = await savePath();
                    setPath(moved);
                    setSavedPath(moved);
                    setUseDefault(false);
                } catch (reason) {
                    const { message, details } = reasonOf(reason);
                    const different = (details as { reason?: unknown } | undefined)?.reason === DIFFERENT_REPOSITORY;
                    setPathError(gitChanged && different ? m.desktop_space_folder_edit_repository_first() : message);
                    return;
                }
                applied = true;
            }
            if (nameChanged && rename) {
                if (!(await rename(name.trim() || null))) return;
                setSavedName(name.trim());
                applied = true;
            }
            if (gitChanged && setup && folder && !(await saveRepository(setup, folder))) return;
            if (accessChanged && !(await access.save())) return;
            complete = true;
        } catch (reason) {
            setSaveError(reasonOf(reason).message);
        } finally {
            if (!complete && applied) setPartlySaved(true);
            saving.current = false;
            setPending(false);
            modal.setDismissable(true);
        }
        if (complete) modal.cancel();
    };

    return (
        <DialogLayout
            title={m.desktop_space_folder_edit_title()}
            onSubmit={() => void submit()}
            actions={
                <>
                    <Button variant="bordered" isDisabled={isPending} onPress={() => modal.cancel()}>
                        {m.common_cancel()}
                    </Button>
                    <Button type="submit" color="contrast" isDisabled={!canSubmit} isPending={isPending}>
                        {m.common_save()}
                    </Button>
                </>
            }
        >
            <FormField layout="vertical">
                <FormField.Label>{m.desktop_settings_copy_folder_name()}</FormField.Label>
                <Input
                    type="text"
                    aria-label={m.desktop_settings_copy_folder_name()}
                    value={name}
                    placeholder={rename ? defaultName : undefined}
                    onChange={setName}
                    isReadOnly={!rename}
                    isDisabled={isPending}
                    maxLength={100}
                    autoFocus={Boolean(rename)}
                />
            </FormField>
            {(path !== undefined || browse || reset) && (
                <FormField layout="vertical" descriptionPlacement="bottom">
                    {reset ? (
                        <Box direction="row" align="center" justify="between" gap="sm" className={styles.pathHeader}>
                            <FormField.Label>{m.desktop_settings_folder_path()}</FormField.Label>
                            {!useDefault && (
                                <Button
                                    size="xs"
                                    variant="transparent"
                                    className={styles.pathAction}
                                    isDisabled={Boolean(pathBlocked) || isPending || isBrowsing}
                                    onPress={() => {
                                        setUseDefault(true);
                                        setPathError(undefined);
                                    }}
                                >
                                    {m.desktop_settings_folder_use_default()}
                                </Button>
                            )}
                        </Box>
                    ) : (
                        <FormField.Label>{m.desktop_settings_folder_path()}</FormField.Label>
                    )}
                    <Box direction="row" align="center" gap="sm">
                        <Input
                            type="text"
                            className={styles.pathInput}
                            aria-label={m.desktop_settings_folder_path()}
                            value={
                                useDefault
                                    ? m.desktop_space_folder_location_default()
                                    : path
                                      ? tildePath(path, home)
                                      : ''
                            }
                            placeholder={m.desktop_space_folders_not_on_device()}
                            isReadOnly
                        />
                        {browse && (
                            <Button
                                variant="filled"
                                isDisabled={Boolean(pathBlocked) || isPending || isBrowsing}
                                onPress={() => void pick()}
                            >
                                {m.desktop_settings_clone_browse()}
                            </Button>
                        )}
                    </Box>
                    {pathBlocked && <FormField.Description>{pathBlocked}</FormField.Description>}
                    {pathError && (
                        <Box direction="row" align="center" justify="between" gap="sm">
                            <Text role="alert" variant="sm" color="danger" wrap="anywhere">
                                {pathError}
                            </Text>
                            {!useDefault && movePath && (
                                <Button
                                    variant="filled"
                                    size="sm"
                                    onPress={() => {
                                        setPath(savedPath);
                                        setPathError(undefined);
                                    }}
                                >
                                    {m.desktop_settings_copy_reset()}
                                </Button>
                            )}
                        </Box>
                    )}
                </FormField>
            )}
            {repositoryUrl && (
                <FormField layout="vertical">
                    <FormField.Label>{m.desktop_settings_copy_repository_address()}</FormField.Label>
                    <Input
                        type="text"
                        aria-label={m.desktop_settings_copy_repository_address()}
                        value={typed}
                        onChange={value => {
                            setTyped(value);
                            setRepositoryError(undefined);
                        }}
                        isReadOnly={!repository}
                        isDisabled={isPending}
                    />
                    {(repositoryError || (gitChanged && !isValidAddress)) && (
                        <Text role="alert" variant="sm" color="danger" wrap="anywhere">
                            {repositoryError ?? m.desktop_settings_clone_invalid_url()}
                        </Text>
                    )}
                    {readsRelated && (
                        <Box gap="sm" className={styles.repositoryDetails}>
                            <Text variant="sm" color="secondary" wrap="anywhere">
                                {m.desktop_space_folders_repository_hint()}
                            </Text>
                            {twins.length > 0 && (
                                <Box gap="xxs">
                                    <Checkbox isSelected={withTwins} isDisabled={isPending} onChange={setWithTwins}>
                                        {m.desktop_space_folders_repository_others({ count: spaceNames.length })}
                                    </Checkbox>
                                    <Text variant="sm" color="secondary" wrap="anywhere" className={styles.names}>
                                        {spaceNames.join(', ')}
                                    </Text>
                                </Box>
                            )}
                            {unread.length > 0 && (
                                <Text variant="sm" color="secondary" wrap="anywhere">
                                    {m.desktop_space_folders_repository_unread({ names: unread.join(', ') })}
                                </Text>
                            )}
                        </Box>
                    )}
                </FormField>
            )}
            {showsAccess && <FolderGitHubAccessField access={access} isDisabled={isPending} />}
            {partlySaved && (
                <Text role="status" variant="sm" color="warning">
                    {m.desktop_space_folder_edit_partial()}
                </Text>
            )}
            {saveError && (
                <Text role="alert" variant="sm" color="danger" wrap="anywhere">
                    {saveError}
                </Text>
            )}
        </DialogLayout>
    );
}
