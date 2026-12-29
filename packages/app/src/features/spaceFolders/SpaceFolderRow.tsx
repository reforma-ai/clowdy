import { Box } from '@clowdy/components/Box';
import { Button } from '@clowdy/components/Button';
import { Menu, MenuItem, MenuSection, MenuSeparator, MenuTrigger } from '@clowdy/components/List';
import { Popover } from '@clowdy/components/Popover';
import { SwitchIndicator } from '@clowdy/components/Switch';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { ChevronDown } from '@clowdy/icons/12';
import { ArrowUpRight, Close, Copy, Edit, EyeOff, Folder, GitFolder, More } from '@clowdy/icons/14';
import { Github } from '@clowdy/icons/logo';
import { observer } from 'mobx-react-lite';

import { useOptionalPlaceTransport } from '../../daemon/usePlaceTransport';
import { tildePath } from '../../shared/displayPath';
import { homeFolder } from '../../shared/homeFolder';
import { CloneProgress, ProgressLine } from '../../shell/CloneProgress';
import { GitHubAccessActions } from '../changes/GitHubAccessActions';
import { openGitSetupModal } from '../changes/GitSetupModal';
import { canOpenPaths, chosenPrograms, OpenInSubmenu, openActions, openEffects, useOpenApps } from '../openWith';
import { isRemoteDaemon } from '../remote/useRemoteMode';
import { type FolderView, siteName } from '../settings/projects/projectView';
import { presentCloneError } from './cloneErrorCopy';
import { type FolderClone, spaceClones } from './spaceClones';

import type { ReactNode } from 'react';
import type { CloneFailure, CloneJob } from '../../shell/cloneJob';
import type { FolderSetupRow, SpaceFolderSetup } from './SpaceFolderSetup';

/** One folder of a Space on one device, as its window shows it. */
export interface SpaceFolderEntry {
    name: string;
    /** The folder in the Space's project on the device; absent for one that has no place there. */
    view?: FolderView;
    /** What the Space says of it; absent until the device has answered. */
    row?: FolderSetupRow;
    setup?: SpaceFolderSetup;
    /** The clone that gives it its repository. */
    clone?: FolderClone;
    /** The clone that adds it to the Space. */
    job?: CloneJob;
    preparationError?: string;
}

const isReady = ({ view }: SpaceFolderEntry) => Boolean(view && !view.setup && !view.missing);
const failureOf = ({ row, clone }: SpaceFolderEntry): CloneFailure | undefined =>
    row?.failure ?? (clone && spaceClones.failureOf(clone));
const jobOf = ({ job, clone }: SpaceFolderEntry) =>
    job ?? (clone && spaceClones.jobOf(clone.projectId, clone.folderId));
/** Whether its repository is being cloned into it. */
const isCloning = ({ clone }: SpaceFolderEntry) =>
    Boolean(clone && spaceClones.isRunning(clone.projectId, clone.folderId));
const isGitMissing = ({ view, setup }: SpaceFolderEntry) =>
    Boolean(view?.setup?.cloneUrl) && setup?.root.githubFor(setup.transport).setup?.git?.installed === false;
/** The copies on the device that wait for the user's choice. */
const copiesOf = ({ row, view }: SpaceFolderEntry) =>
    row && !(view && !view.setup) && !view?.setup?.cloning ? row.candidates : [];

function errorOf(entry: SpaceFolderEntry): { text: string; calm: boolean } | undefined {
    const failure = failureOf(entry);
    if (failure) {
        const presented = presentCloneError(failure);
        return { text: presented.message, calm: presented.calm };
    }
    const text =
        (entry.setup?.error ? undefined : entry.preparationError) ??
        (isGitMissing(entry) ? m.desktop_git_not_installed() : undefined);
    if (!text) return undefined;
    // Keep pre-existing daemon preparation wording verbatim while adopting calm setup tone when actionable.
    const presented = presentCloneError({ message: text });
    return { text, calm: presented.calm };
}

/** What a folder that is not ready still needs, in a few words. */
function needOf(entry: SpaceFolderEntry): string | undefined {
    const { view, setup } = entry;
    if (!view) return setup?.unpaired ? undefined : m.desktop_space_folders_not_on_device();
    if (!view.setup) return undefined;
    const copies = copiesOf(entry).length;
    if (copies) return m.desktop_space_folders_copies_found({ count: copies });
    if (view.setup.hasFiles) return m.desktop_space_folders_has_files();
    return view.setup.cloneUrl ? m.desktop_space_folders_not_cloned() : m.desktop_space_folders_needs_files();
}

/** The line under the name of a folder that is not ready, in place of its path. Nothing for a ready one, whose path stands there. */
export function spaceFolderStatus(entry: SpaceFolderEntry): ReactNode {
    const { view, row, setup } = entry;
    const job = jobOf(entry);
    if (job) return <CloneProgress job={job} />;
    if (isReady(entry)) return undefined;
    const error = isCloning(entry) ? undefined : errorOf(entry);
    if (error) return <FolderError text={error.text} calm={error.calm} />;
    if (view?.missing) return <MissingFolder path={view.folder.path} />;
    if (view?.setup?.cloning || isCloning(entry))
        return <ProgressLine role="status">{m.desktop_settings_clone_pending()}</ProgressLine>;
    if (view?.setup && !row && setup?.status === 'loading')
        return <ProgressLine role="status">{m.desktop_space_folders_looking()}</ProgressLine>;
    const need = needOf(entry);
    return (
        need && (
            <Text role="status" variant="sm" color="warning">
                {need}
            </Text>
        )
    );
}

function FolderError({ text, calm = false }: { text: string; calm?: boolean }) {
    return (
        <Text role="alert" variant="sm" color={calm ? 'warning' : 'danger'} wrap="anywhere">
            {text}
        </Text>
    );
}

function MissingFolder({ path }: { path: string }) {
    const home = homeFolder.forTransport(useOptionalPlaceTransport());
    return (
        <Text variant="sm" color="warning" wrap="anywhere">
            {m.desktop_space_folders_missing({ path: tildePath(path, home) })}
        </Text>
    );
}

/** Under that line, only when something went wrong: the reason for a folder that keeps its path, and the way out. */
export const SpaceFolderProblem = observer(function SpaceFolderProblem({ entry }: { entry: SpaceFolderEntry }) {
    const { setup, clone } = entry;
    const error = errorOf(entry);
    if (!error || !setup || jobOf(entry) || isCloning(entry)) return null;
    const failure = failureOf(entry);
    const presented = failure ? presentCloneError(failure) : presentCloneError({ message: error.text });
    const needsGitHelp = isGitMissing(entry) || presented.setupProblem !== undefined;
    const deviceName = setup.root.daemonLabel(setup.daemonId);

    return (
        <Box gap="xs" align="start">
            {isReady(entry) && <FolderError text={error.text} calm={error.calm} />}
            {failure && !needsGitHelp && <GitHubAccessActions details={failure.details} transport={setup.transport} />}
            {needsGitHelp && (
                <Button
                    variant="inline"
                    size="sm"
                    onPress={() =>
                        openGitSetupModal({
                            root: setup.root,
                            transport: setup.transport,
                            deviceName,
                            failure: failure ?? { message: error.text },
                            url: clone?.url ?? entry.view?.setup?.cloneUrl,
                            onRetry: clone
                                ? () => {
                                      setup.forgetFailures();
                                      void spaceClones.clone(clone);
                                  }
                                : undefined,
                        })
                    }
                >
                    {m.desktop_conversation_set_up_git()}
                </Button>
            )}
        </Box>
    );
});

interface SpaceFolderActionProps {
    entry: SpaceFolderEntry;
    /** Asks where the folder is and puts it there. Absent where the device's folders cannot be browsed. */
    onPick?: () => void;
    /** Asks for a repository and clones it into the folder's place, for one that is gone and that nothing says the address of. */
    onCloneFromGit?: () => void;
    isDisabled?: boolean;
    onCancel?: () => void;
}

/** Whether the button of the folder already asks for its place, so its menu does not. */
function asksForPlace(entry: SpaceFolderEntry): boolean {
    return copiesOf(entry).length > 0 || Boolean(entry.view?.setup?.hasFiles) || (!isReady(entry) && !entry.clone);
}

/** The one button of a folder: the next step for one that is not ready, or the end of a clone. A ready folder has none. */
export const SpaceFolderAction = observer(function SpaceFolderAction({
    entry,
    onPick,
    onCloneFromGit,
    isDisabled,
    onCancel,
}: SpaceFolderActionProps) {
    const { name, view, row, setup, clone } = entry;
    if (jobOf(entry) || isCloning(entry))
        return (
            <Button
                variant="ghost"
                size="sm"
                onPress={clone && !entry.job ? () => spaceClones.cancel(clone.projectId, clone.folderId) : onCancel}
                isDisabled={(!clone || Boolean(entry.job)) && !onCancel}
            >
                {m.common_cancel()}
            </Button>
        );
    if (isReady(entry)) return null;

    const startClone = (moveAside?: true) => {
        if (!clone) return;
        setup?.forgetFailures();
        void spaceClones.clone(moveAside ? { ...clone, moveAside } : clone);
    };
    const other = onPick && (
        <MenuItem id="other" icon={<Folder />} text={m.desktop_space_folders_other()} onAction={onPick} />
    );
    const copies = copiesOf(entry);
    const aside = clone && view?.setup?.hasFiles && (
        <MenuItem
            id="aside"
            icon={<Copy />}
            text={m.desktop_space_folders_move_aside()}
            isDisabled={isGitMissing(entry)}
            onAction={() => startClone(true)}
        />
    );

    if (row && setup && copies.length)
        return (
            <FolderStepMenu label={m.desktop_space_folders_choose()} name={name} isDisabled={isDisabled}>
                {copies.map(path => (
                    <CopyItem
                        key={path}
                        path={path}
                        onChoose={() =>
                            void setup.choosePath(row.folder.id, path, {
                                previousPath: view?.folder.path,
                                create: false,
                            })
                        }
                    />
                ))}
                {(clone || other) && <MenuSeparator />}
                {aside}
                {clone && !aside && (
                    <MenuItem
                        id="clone"
                        icon={<Copy />}
                        text={m.desktop_space_folders_clone_new()}
                        isDisabled={isGitMissing(entry)}
                        onAction={() => startClone()}
                    />
                )}
                {other}
            </FolderStepMenu>
        );
    if (aside)
        return (
            <FolderStepMenu label={m.desktop_space_folders_fix()} name={name} isDisabled={isDisabled}>
                {aside}
                {other}
            </FolderStepMenu>
        );
    if (clone)
        return (
            <Button variant="ghost" size="sm" isDisabled={isDisabled} onPress={() => startClone()}>
                {spaceClones.failureOf(clone) ? m.common_retry() : m.desktop_settings_clone_submit()}
            </Button>
        );
    if (onCloneFromGit)
        return (
            <Button
                variant="ghost"
                size="sm"
                aria-label={`${m.desktop_space_folders_clone_again()}: ${name}`}
                isDisabled={isDisabled}
                onPress={onCloneFromGit}
            >
                {m.desktop_space_folders_clone_again()}
            </Button>
        );
    return (
        onPick && (
            <Button
                variant="ghost"
                size="sm"
                aria-label={m.desktop_settings_project_locate_folder({ name })}
                isDisabled={isDisabled}
                onPress={onPick}
            >
                {m.desktop_space_folders_choose_folder()}
            </Button>
        )
    );
});

function FolderStepMenu({
    label,
    name,
    isDisabled,
    children,
}: {
    label: string;
    name: string;
    isDisabled?: boolean;
    children: ReactNode;
}) {
    return (
        <MenuTrigger>
            <Button variant="ghost" size="sm" aria-label={`${label}: ${name}`} isDisabled={isDisabled}>
                {label}
                <ChevronDown />
            </Button>
            <Popover placement="bottom end" spacing="xs">
                <Menu aria-label={`${label}: ${name}`} size="sm">
                    {children}
                </Menu>
            </Popover>
        </MenuTrigger>
    );
}

/** The device looks for free copies first, so one that is left to choose is in use by another Space. */
function CopyItem({ path, onChoose }: { path: string; onChoose: () => void }) {
    const home = homeFolder.forTransport(useOptionalPlaceTransport());
    return (
        <MenuItem
            id={path}
            icon={<Folder />}
            text={tildePath(path, home)}
            description={m.desktop_space_folders_used_by_other()}
            stacked
            onAction={onChoose}
        />
    );
}

interface SpaceFolderMenuProps extends Omit<SpaceFolderActionProps, 'onCancel'> {
    /** Why the folder cannot be moved now. */
    pickBlocked?: string;
    isHidden?: boolean;
    onToggleHidden?: () => void;
    onRename?: () => void;
    /** Gives the folder another repository, in the Space and so for everybody. */
    onChangeRepository?: () => void;
    onRemove?: () => void;
    isRemoveDisabled?: boolean;
}

/** What a folder can have done to it at any time. The menu stands in every row, so nothing in the list moves under the pointer. */
export function SpaceFolderMenu(props: SpaceFolderMenuProps) {
    const { entry, onPick, onCloneFromGit, onToggleHidden, onRename, onChangeRepository, onRemove } = props;
    const { name, view } = entry;
    // Programs of this computer open the folders on it, also the ones that still wait for their files.
    const isRemote = isRemoteDaemon(useOptionalPlaceTransport());
    const openPath = view && !view.missing && canOpenPaths() && !isRemote ? view.folder.path : undefined;
    const canPick = onPick && (onCloneFromGit || !asksForPlace(entry));
    if (
        !onRename &&
        !onChangeRepository &&
        !canPick &&
        !openPath &&
        !view?.remote?.href &&
        !onToggleHidden &&
        !onRemove
    )
        return null;

    return (
        <MenuTrigger>
            <Button
                iconOnly
                size="sm"
                variant="filling"
                color="secondary"
                aria-label={m.desktop_space_folders_more({ name })}
                data-folder-menu
            >
                <More />
            </Button>
            <Popover placement="bottom end" spacing="xs">
                <SpaceFolderMenuItems {...props} onPick={canPick ? onPick : undefined} openPath={openPath} />
            </Popover>
        </MenuTrigger>
    );
}

/** The items by themselves, so the programs of the computer are read when a menu opens and not for every row. */
function SpaceFolderMenuItems({
    entry,
    onPick,
    openPath,
    pickBlocked,
    isDisabled,
    isHidden = false,
    onToggleHidden,
    onRename,
    onChangeRepository,
    onRemove,
    isRemoveDisabled,
}: SpaceFolderMenuProps & { openPath?: string }) {
    const programs = chosenPrograms(useOpenApps());
    const remote = entry.view?.remote;
    const site = remote?.href && siteName(remote.href);
    const actions = openPath
        ? openActions({
              target: { path: openPath, relative: '', kind: 'directory' },
              programs,
              effects: openEffects,
          }).filter(action => action.program)
        : [];
    const hasTopItems = Boolean(onRename || onChangeRepository || onPick || actions.length > 0 || site);

    return (
        <Menu
            aria-label={m.desktop_space_folders_more({ name: entry.name })}
            size="sm"
            selectionAppearance="control"
            dependencies={[isHidden]}
        >
            {onRename && <MenuItem id="rename" icon={<Edit />} text={m.common_rename()} onAction={onRename} />}
            {onPick && (
                <MenuItem
                    id="change"
                    icon={<Folder />}
                    text={
                        entry.view?.missing ? m.desktop_space_folders_choose_folder() : m.desktop_space_folders_change()
                    }
                    description={pickBlocked}
                    stacked
                    isDisabled={isDisabled || Boolean(pickBlocked)}
                    onAction={onPick}
                />
            )}
            {onChangeRepository && (
                <MenuItem
                    id="repository"
                    icon={<GitFolder />}
                    text={m.desktop_space_folders_change_repository()}
                    isDisabled={isDisabled}
                    onAction={onChangeRepository}
                />
            )}
            <OpenInSubmenu
                actions={actions}
                onAction={key => actions.find(action => action.id === key)?.run()}
                separate={false}
            />
            {site && (
                <MenuItem
                    id="open"
                    icon={site === 'GitHub' ? <Github size={14} /> : <ArrowUpRight />}
                    text={m.desktop_open_in_named({ name: site })}
                    href={remote.href}
                    target="_blank"
                    rel="noreferrer"
                />
            )}
            {onToggleHidden && (
                <>
                    {hasTopItems && <MenuSeparator />}
                    <MenuSection
                        aria-label={m.desktop_space_folder_hide()}
                        selectionMode="multiple"
                        selectedKeys={isHidden ? ['hide'] : []}
                        onSelectionChange={() => onToggleHidden()}
                    >
                        <MenuItem
                            id="hide"
                            icon={<EyeOff />}
                            text={m.desktop_space_folder_hide()}
                            shouldCloseOnSelect={false}
                            endAffix={<SwitchIndicator size="sm" isSelected={isHidden} />}
                        />
                    </MenuSection>
                </>
            )}
            {onRemove && (
                <>
                    {!onToggleHidden && hasTopItems && <MenuSeparator />}
                    <MenuItem
                        id="remove"
                        icon={<Close />}
                        text={m.desktop_workspace_remove()}
                        isDanger
                        isDisabled={isRemoveDisabled}
                        onAction={onRemove}
                    />
                </>
            )}
        </Menu>
    );
}
