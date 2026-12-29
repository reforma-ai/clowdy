import { Button } from '@clowdy/components/Button';
import { Checkbox } from '@clowdy/components/Checkbox';
import { FormField } from '@clowdy/components/FormField';
import { Input } from '@clowdy/components/Input';
import { useModalContext } from '@clowdy/components/Modal';
import { DialogLayout, openFormDialog } from '@clowdy/components/modals';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { repositoryIdentityOf } from '@clowdy/protocol';
import { useEffect, useState } from 'react';

import { reasonOf } from '../../shell/cloneJob';
import { isPortableGitUrl } from '../backends/spaceSync';
import styles from './ChangeRepositoryDialog.module.css';

import type { BackendFolder } from '@clowdy/protocol';
import type { SpaceFolderSetup } from './SpaceFolderSetup';

/** A folder of another Space of the organization that has the same repository. */
interface Twin {
    folder: BackendFolder;
    spaceName: string;
}

/** Whether the server keeps the former address of a folder, which is what the clones on the other devices follow. */
export const canChangeRepository = (folder: BackendFolder): boolean => folder.git?.previous !== undefined;

/** Asks for the new address of a folder's repository and gives it to the Space, for everybody. */
export function openChangeRepository(setup: SpaceFolderSetup, folder: BackendFolder): void {
    if (!folder.git) return;
    openFormDialog({
        width: 460,
        component: <ChangeRepositoryForm setup={setup} opened={folder} />,
    });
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

function ChangeRepositoryForm({ setup, opened }: { setup: SpaceFolderSetup; opened: BackendFolder }) {
    const { modal } = useModalContext();
    const [folder, setFolder] = useState(opened);
    const url = folder.git?.url ?? '';
    const [typed, setTyped] = useState(url);
    const [search, setSearch] = useState<Search>();
    const [withTwins, setWithTwins] = useState(true);
    const [isPending, setPending] = useState(false);
    const [error, setError] = useState<string>();
    const address = typed.trim();
    const isValid = isPortableGitUrl(address);
    // Not before the other Spaces answered, or their folders would keep the old address without a word.
    const canSubmit = isValid && address !== url && search !== undefined;
    const { twins, unread } = search ?? { twins: [], unread: [] };
    const spaceNames = [...new Set(twins.map(({ spaceName }) => spaceName))];

    useEffect(() => {
        let current = true;
        setSearch(undefined);
        void findTwins(setup, url).then(found => {
            if (current) setSearch(found);
        });
        return () => {
            current = false;
        };
    }, [setup, url]);

    const submit = async () => {
        if (!canSubmit || isPending) return;
        setPending(true);
        setError(undefined);
        try {
            await setup.changeRepository(folder, address);
        } catch (reason) {
            // Somebody else may have changed it since the window was opened: the next try starts from what it is now.
            const now = (await setup.foldersOf(folder.spaceId).catch(() => undefined))?.find(
                ({ id }) => id === folder.id
            );
            const isMoved = now?.git && now.git.url !== url;
            if (isMoved) setFolder(now);
            setError(
                isMoved
                    ? m.desktop_space_folders_repository_changed_meanwhile({ url: now.git!.url })
                    : reasonOf(reason).message
            );
            setPending(false);
            return;
        }
        const chosen = withTwins ? twins : [];
        const results = await Promise.allSettled(chosen.map(twin => setup.changeRepository(twin.folder, address)));
        const failed = chosen.filter((_, index) => results[index]!.status === 'rejected');
        modal.cancel();
        if (failed.length)
            toast.error({
                message: m.desktop_space_folders_repository_failed({
                    names: [...new Set(failed.map(({ spaceName }) => spaceName))].join(', '),
                }),
            });
        else toast.success({ message: m.desktop_space_folders_repository_changed() });
        await setup.load();
    };

    return (
        <DialogLayout
            title={m.desktop_space_folders_repository_title({ name: folder.name })}
            description={m.desktop_space_folders_repository_hint()}
            onSubmit={() => void submit()}
            actions={
                <Button type="submit" color="contrast" fullWidth isDisabled={!canSubmit} isPending={isPending}>
                    {m.desktop_space_folders_repository_submit()}
                </Button>
            }
        >
            <FormField layout="vertical">
                <FormField.Label>{m.desktop_settings_copy_repository_address()}</FormField.Label>
                <Input
                    type="text"
                    aria-label={m.desktop_settings_copy_repository_address()}
                    value={typed}
                    onChange={value => {
                        setTyped(value);
                        setError(undefined);
                    }}
                    placeholder="https://github.com/owner/repo.git"
                    isDisabled={isPending}
                    autoFocus
                />
                {(error || (address && !isValid)) && (
                    <Text role="alert" variant="sm" color="danger" wrap="anywhere" className={styles.error}>
                        {error ?? m.desktop_settings_clone_invalid_url()}
                    </Text>
                )}
            </FormField>
            {twins.length > 0 && (
                <div className={styles.twins}>
                    <Checkbox isSelected={withTwins} isDisabled={isPending} onChange={setWithTwins}>
                        {m.desktop_space_folders_repository_others({ count: spaceNames.length })}
                    </Checkbox>
                    <Text variant="sm" color="secondary" wrap="anywhere" className={styles.names}>
                        {spaceNames.join(', ')}
                    </Text>
                </div>
            )}
            {unread.length > 0 && (
                <Text variant="sm" color="secondary" wrap="anywhere">
                    {m.desktop_space_folders_repository_unread({ names: unread.join(', ') })}
                </Text>
            )}
        </DialogLayout>
    );
}
