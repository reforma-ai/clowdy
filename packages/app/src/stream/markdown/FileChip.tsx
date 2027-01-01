import { Chip } from '@clowdy/components/Chip';
import { FileIcon } from '@clowdy/components/FileIcon';
import { For } from '@clowdy/components/For';
import { Menu, MenuHeader, MenuItem, MenuSection } from '@clowdy/components/List';
import { Popover, PopoverScroll, useContextMenu } from '@clowdy/components/Popover';
import { Pressable } from '@clowdy/components/Pressable';
import { Show } from '@clowdy/components/Show';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { Folder, Globe } from '@clowdy/icons/14';
import { use, useEffect, useState } from 'react';

import { isWebPage } from '../../bridge/browser';
import { usePlaceTransport } from '../../daemon/usePlaceTransport';
import { useOpenFileInBrowser } from '../../features/browser/useOpenFileInBrowser';
import { canDownloadOutsidePath, downloadOutsideFile } from '../../features/files/downloadFile';
import { openInFiles } from '../../features/files/openInFiles';
import {
    AbsentMenu,
    actionItem,
    chosenPrograms,
    OpenInSubmenu,
    type OpenTarget,
    OpenWithMenu,
    openActions,
    openEffects,
    useFolderGit,
    useOpenApps,
} from '../../features/openWith';
import { currentPlace, placeOf, placePath } from '../../features/sidePanel/currentPlace';
import { tildePath } from '../../shared/displayPath';
import { homeFolder } from '../../shared/homeFolder';
import { useProjectState, useProjectUi, useRootStore } from '../../stores';
import { StreamLinksContext } from '../StreamLinks';
import { pathForCheckout, relativeToolPath } from '../toolView';
import { findChipFiles, useFoundFiles } from './chipFind';
import { chipLabelFromPath, isDirectoryPath, isOutsidePath, normalizeChipPath } from './chipPath';
import { useSelectionPress } from './selectionPress';

import type { PressEvent } from 'react-aria-components';
import type { Place } from '../../features/sidePanel/currentPlace';
import type { RootStore } from '../../stores';

/** How many of the files a written path could mean are listed to choose from. */
const MATCHES_SHOWN = 10;

export interface FileChipProps {
    /** A path inside the project, as an agent or a person wrote it. */
    path: string;
    /** `12` or `12-20`, from a citation of lines. */
    lines?: string;
    /** Open the source at this 1-based line when following an exact search result. */
    selectLine?: number;
    /** The message wrote the path itself rather than a link to it, so one outside the chat's checkout is shown whole: its name alone does not say where it is. */
    isWritten?: boolean;
    className?: string;
}

type Resolution = Awaited<ReturnType<RootStore['transport']['resolvePath']>>;

async function resolve(root: RootStore, projectId: OpenTarget['projectId'], place: Place, path: string) {
    const transport = root.transportFor({ projectId, workspaceId: place.workspace?.id });
    return transport.resolvePath(
        projectId,
        { folderId: place.folder.id, workspaceId: place.workspace?.id },
        pathForCheckout(path, placePath(place))
    );
}

/** Search relative paths, but never reinterpret an explicitly rooted path. */
const searchable = (path: string) =>
    path !== '' &&
    path !== '.' &&
    path !== '..' &&
    path !== '~' &&
    !/^(?:[\\/]|\.{1,2}[\\/]|~[\\/]|[A-Za-z]:)/.test(path);

function ResolvedMenu({
    path,
    kind,
    place,
    onClose,
}: {
    path: string;
    kind: OpenTarget['kind'];
    place: Place;
    onClose: () => void;
}) {
    const root = useRootStore();
    const project = useProjectState();
    const [read, setRead] = useState<{ path: string; result?: Resolution; error?: true }>();
    useEffect(() => {
        let active = true;
        resolve(root, project.id, place, path).then(
            result => {
                if (active) setRead({ path, result });
            },
            () => {
                if (active) setRead({ path, error: true });
            }
        );
        return () => {
            active = false;
        };
    }, [root, project.id, place.folder.id, place.workspace?.id, path]);
    const result = read?.path === path ? read.result : undefined;
    const target: OpenTarget = {
        projectId: project.id,
        ...place,
        path: result?.path ?? path,
        relative: result?.relative ?? (searchable(path) && !/[\\/]/.test(path) ? path : ''),
        kind: result?.kind ?? kind,
    };
    if (result?.kind && result.relative !== null) return <ExistingMenu target={target} onClose={onClose} />;
    if (result?.kind) return <OutsideMenu path={result.path} kind={result.kind} place={place} onClose={onClose} />;
    if (result && searchable(path) && kind === 'file')
        return <MissingMenu target={target} path={path} onClose={onClose} />;
    return (
        <AbsentMenu
            target={target}
            isLooking={!read || read.path !== path}
            unavailable={read?.error}
            onClose={onClose}
        />
    );
}

function ExistingMenu({ target, onClose }: { target: OpenTarget; onClose: () => void }) {
    const git = useFolderGit(target.projectId, target.folder.id, target.workspace);
    return (
        <OpenWithMenu target={target} git={git} onClose={onClose} aria-label={m.desktop_conversation_file_actions()} />
    );
}

function MissingMenu({ target, path, onClose }: { target: OpenTarget; path: string; onClose: () => void }) {
    const found = useFoundFiles({ ...target, relative: path }, true);
    if (found?.length === 1) {
        return <ResolvedMenu path={found[0]!} kind="file" place={placeOf(target)} onClose={onClose} />;
    }
    if (found && found.length > 1) return <MatchesMenu target={target} found={found} onClose={onClose} />;
    return (
        <AbsentMenu target={target} isLooking={found === undefined} unavailable={found === null} onClose={onClose} />
    );
}

/** The files that a written path could mean, one row each, the first few of them; pressing a row opens that file in the Files tab. */
function MatchesMenu({ target, found, onClose }: { target: OpenTarget; found: string[]; onClose: () => void }) {
    const root = useRootStore();
    const [selected, setSelected] = useState<string>();
    if (selected) return <ResolvedMenu path={selected} kind="file" place={placeOf(target)} onClose={onClose} />;

    return (
        <PopoverScroll>
            <Menu
                aria-label={m.desktop_conversation_file_actions()}
                size="sm"
                onAction={key => {
                    const selected = String(key);
                    void resolve(root, target.projectId, placeOf(target), selected).then(
                        async result => {
                            if (
                                result.kind &&
                                result.relative !== null &&
                                (await openInFiles(root, target.projectId, placeOf(target), result.relative))
                            )
                                onClose();
                            else setSelected(selected);
                        },
                        () => setSelected(selected)
                    );
                }}
            >
                <MenuSection aria-label={m.desktop_files()}>
                    <MenuHeader>{m.desktop_conversation_several_files_match()}</MenuHeader>
                    <For each={found.slice(0, MATCHES_SHOWN)}>
                        {path => (
                            <MenuItem key={path} id={path} icon={<FileIcon path={path} kind="file" />} textValue={path}>
                                {path}
                            </MenuItem>
                        )}
                    </For>
                </MenuSection>
            </Menu>
        </PopoverScroll>
    );
}

/** Actions for an existing path outside the current tree. */
function OutsideMenu({
    path,
    kind,
    place,
    onClose,
}: {
    path: string;
    kind: OpenTarget['kind'];
    place: Place;
    onClose: () => void;
}) {
    const project = useProjectState();
    const apps = useOpenApps();
    const openInBrowser = useOpenFileInBrowser({
        target: { projectId: project.id, workspaceId: place.workspace?.id },
        outside: true,
    });
    const transport = usePlaceTransport({ projectId: project.id, workspaceId: place.workspace?.id });
    const actions = openActions({
        target: { path, relative: '', kind },
        programs: chosenPrograms(apps),
        effects: openEffects,
        inBrowser: openInBrowser && (() => openInBrowser(path)),
        download:
            kind === 'file' && canDownloadOutsidePath(transport)
                ? () => void downloadOutsideFile(transport, project.id, place, path)
                : undefined,
    });
    const run = (key: string) => {
        onClose();
        actions.find(action => action.id === key)?.run();
    };

    return (
        <PopoverScroll>
            <Menu aria-label={m.desktop_conversation_file_actions()} size="sm" onAction={key => run(String(key))}>
                <For each={actions.filter(action => action.group === 'inside')}>{actionItem}</For>
                <For each={actions.filter(action => action.group === 'copy')}>{actionItem}</For>
                <OpenInSubmenu actions={actions.filter(action => action.group === 'outside')} onAction={run} />
            </Menu>
        </PopoverScroll>
    );
}

/** Resolves a chat path in its owning environment before opening it or offering actions. */
export function FileChip(props: FileChipProps) {
    const { machineContentUnavailable } = use(StreamLinksContext);
    if (machineContentUnavailable)
        return (
            <code>
                {props.path}
                {props.lines && `:${props.lines}`}
            </code>
        );
    return <MachineFileChip {...props} />;
}

function MachineFileChip({ path, lines, selectLine, isWritten, className }: FileChipProps) {
    const root = useRootStore();
    const project = useProjectState();
    const ui = useProjectUi();
    const contextMenu = useContextMenu();
    // A web page has two ways to open: its source in the Files tab, and the page in the Browser tab. A press asks which, in a small menu of its own.
    const pageMenu = useContextMenu();
    const [page, setPage] = useState<{ path: string; relative: string }>();
    const { onPressStart, isSelectionPress } = useSelectionPress();
    const clean = normalizeChipPath(path);
    const written = path.trim();
    const current = currentPlace(project, ui);
    const openInBrowser = useOpenFileInBrowser({
        target: { projectId: project.id, workspaceId: current.workspace?.id },
    });
    const relative = relativeToolPath(clean, placePath(current));
    const tooltip = relative && !relative.split('/').includes('..') ? relative : clean;
    const name = chipLabelFromPath(clean) || written;
    const label = lines ? `${name} (${lines})` : name;
    const home = homeFolder.forTransport(
        root.transportFor({ projectId: project.id, workspaceId: current.workspace?.id })
    );
    const outside = isWritten && isOutsidePath(clean, placePath(current), home) ? tildePath(clean, home) : undefined;

    const open = async (event: PressEvent) => {
        if (isSelectionPress(event)) return;

        // Where the menu opens if there is nothing to open: at the pointer, or under the chip for a press from the keyboard or a screen reader (which have no
        // pointer). Read before waiting, since the chip may be gone after that.
        const target = event.target as Element;
        const { left, top, bottom } = target.getBoundingClientRect();
        const [x, y] =
            event.pointerType === 'keyboard' || event.pointerType === 'virtual'
                ? [left, bottom]
                : [left + event.x, top + event.y];

        // ⌘ on a Mac, Ctrl on Windows: the menu, as a right-click gives it, in place of opening the file.
        if (event.metaKey || event.ctrlKey) {
            contextMenu.openAt(x, y, target.ownerDocument);

            return;
        }

        // Opens a file of the project: in the Files tab, or, for a web page where the browser is available, after the choice between that and the browser.
        const show = async (found: Resolution): Promise<boolean> => {
            if (!found.kind || found.relative === null) return false;

            if (selectLine === undefined && found.kind === 'file' && openInBrowser && isWebPage(found.relative)) {
                setPage({ path: found.path, relative: found.relative });
                pageMenu.openAt(x, y, target.ownerDocument);

                return true;
            }

            return selectLine === undefined
                ? openInFiles(root, project.id, current, found.relative)
                : openInFiles(root, project.id, current, found.relative, {
                      selection: { from: { line: selectLine, column: 1 } },
                  });
        };

        try {
            const result = await resolve(root, project.id, current, written);
            if (await show(result)) return;
            if (!result.kind && searchable(written) && !isDirectoryPath(path)) {
                const found = await findChipFiles(root, project.id, current, written);
                if (found.length === 1 && (await show(await resolve(root, project.id, current, found[0]!)))) return;
            }
        } catch {
            // The menu reports an unknown result instead of claiming the path is absent.
        }
        contextMenu.openAt(x, y, target.ownerDocument);
    };

    return (
        <>
            {outside === undefined ? (
                <Chip
                    className={className}
                    icon={<FileIcon path={clean} kind={isDirectoryPath(path) ? 'directory' : 'file'} />}
                    tooltip={tooltip}
                    aria-label={m.desktop_open_name({
                        name:
                            selectLine === undefined
                                ? clean || m.desktop_workspace_file_name()
                                : `${clean}:${selectLine}`,
                    })}
                    onPressStart={onPressStart}
                    onPress={event => void open(event)}
                    {...contextMenu.areaProps}
                >
                    {label}
                </Chip>
            ) : (
                // Text and not a button element, which Blink never breaks across lines: a long path wraps as other inline code does.
                <Pressable onPressStart={onPressStart} onPress={event => void open(event)}>
                    <span
                        role="button"
                        className={className}
                        data-streamdown="inline-code"
                        aria-label={m.desktop_open_name({ name: outside })}
                        {...contextMenu.areaProps}
                    >
                        {outside}
                    </span>
                </Pressable>
            )}
            <Show when={pageMenu.isOpen && page}>
                {chosen => (
                    <Popover {...pageMenu.popoverProps} placement="bottom start" spacing="xs">
                        <Menu
                            aria-label={m.desktop_conversation_open_page()}
                            size="sm"
                            onAction={key => {
                                pageMenu.close();

                                if (key === 'browser')
                                    openInBrowser?.({
                                        path: chosen.path,
                                        projectId: project.id,
                                        place: current,
                                        relative: chosen.relative,
                                    });
                                else
                                    void openInFiles(root, project.id, current, chosen.relative).then(
                                        opened =>
                                            !opened &&
                                            toast.error({ message: m.desktop_conversation_couldn_t_open_this_path() })
                                    );
                            }}
                        >
                            <MenuItem
                                id="files"
                                icon={<Folder aria-hidden="true" />}
                                textValue={m.desktop_connections_open_in_files()}
                            >
                                {m.desktop_connections_open_in_files()}
                            </MenuItem>
                            <MenuItem
                                id="browser"
                                icon={<Globe aria-hidden="true" />}
                                textValue={m.desktop_conversation_open_in_browser()}
                            >
                                {m.desktop_conversation_open_in_browser()}
                            </MenuItem>
                        </Menu>
                    </Popover>
                )}
            </Show>
            <Show when={contextMenu.isOpen}>
                <Popover {...contextMenu.popoverProps} placement="bottom start" spacing="xs">
                    <ResolvedMenu
                        key={`${current.folder.id}/${current.workspace?.id ?? ''}/${written}`}
                        path={written}
                        kind={isDirectoryPath(path) ? 'directory' : 'file'}
                        place={current}
                        onClose={contextMenu.close}
                    />
                </Popover>
            </Show>
        </>
    );
}
