import {
    Menu,
    MenuHeader,
    MenuItem,
    type MenuProps,
    MenuSection,
    MenuSeparator,
    MenuTrigger,
    SubmenuTrigger,
} from '@clowdy/components/List';
import { Popover, PopoverScroll } from '@clowdy/components/Popover';
import { plainTextToDoc } from '@clowdy/components/RichInput';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { AiStar, ChevronRight, CodeBraces, Link, Plus, Server, TerminalSquare } from '@clowdy/icons/14';
import { mainFolder, type ProjectId } from '@clowdy/protocol';
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';

import { usePlaceTransport } from '../../daemon/usePlaceTransport';
import { type RootStore, useOptionalProjectState, useOptionalRootStore } from '../../stores';
import { useWorkspaceBinding } from '../../stores/WorkspaceBinding';
import { isPlaceReady, type Place } from '../sidePanel/currentPlace';
import { EDIT_LAUNCH_FILE_FAILURE } from './addServer';
import { discoverPackageScripts, type PackageScript, savePackageScript, suggestedScripts } from './packageScripts';
import { type PlaceServers, serversOf } from './serversStore';

import type { PopoverProps } from '@clowdy/components/Popover';
import type { ReactNode } from 'react';
import type { ServerActions } from './useServers';

const LAUNCH_PROMPTS = {
    detect: 'Inspect this project and configure its dev servers and commands in .clowdy/launch.json',
    server: 'Add a dev server to .clowdy/launch.json: ',
    command: 'Add a command to .clowdy/launch.json: ',
    link: 'Add a link to .clowdy/launch.json: ',
} as const;

const inFlightWrites = new Map<string, string>();
const writeListeners = new Set<() => void>();
const notifyWrites = () => writeListeners.forEach(listener => listener());
const subscribeWrites = (listener: () => void) => {
    writeListeners.add(listener);
    return () => void writeListeners.delete(listener);
};

/** Opens a separate New chat draft prefilled with `prompt` for `place` without sending it. */
function openCommandsDraft(
    root: RootStore,
    projectId: ProjectId,
    place: Place,
    prompt: string,
    uiProjectId = projectId
): void {
    const project = root.projectState(projectId);
    if (!project) return;
    const ui = root.projectUi(uiProjectId);
    const mainId = mainFolder(project.project).id;
    const folderId = place.folder.id === mainId ? null : place.folder.id;
    const readyWorkspace = isPlaceReady(place) ? place.workspace : undefined;
    const workspace = readyWorkspace ? { mode: 'existing' as const, path: readyWorkspace.path } : null;
    const resolvedDaemonId = root.resolveDaemonId({
        projectId,
        ...(readyWorkspace && { workspaceId: readyWorkspace.id }),
    });
    const daemonId = resolvedDaemonId;

    ui.openNewDraftWithDoc(plainTextToDoc(prompt), folderId, workspace, daemonId);
    if (readyWorkspace) ui.setDraftWorkspaceRow(readyWorkspace);
}

/** Shared Edit menu for launch commands, servers, and links across Info, Browser, and Terminal. */
export function CommandsEditMenu({
    place,
    servers,
    actions,
    isEmpty = false,
    autoFocus,
    onClose,
}: {
    place: Place;
    servers: PlaceServers | undefined;
    actions: ServerActions;
    isEmpty?: boolean;
    autoFocus?: MenuProps['autoFocus'];
    onClose: () => void;
}) {
    const root = useOptionalRootStore();
    const project = useOptionalProjectState();
    const binding = useWorkspaceBinding();
    const transport = usePlaceTransport();
    const projectId =
        servers?.key.projectId ?? binding?.nativeProjectId ?? project?.id ?? root?.selectedProjectId ?? undefined;
    const folderId = place.folder.id;
    const workspaceId = isPlaceReady(place) ? place.workspace?.id : undefined;
    const files = useMemo(
        () => (projectId && servers ? transport.fileSystem(projectId, folderId, workspaceId) : undefined),
        [transport, projectId, servers, folderId, workspaceId]
    );
    const [scripts, setScripts] = useState<PackageScript[]>();
    const writeKey = servers ? `${servers.key.projectId}/${folderId}/${workspaceId ?? ''}` : '';
    const addingScript = useSyncExternalStore(subscribeWrites, () =>
        writeKey ? inFlightWrites.get(writeKey) : undefined
    );

    useEffect(() => {
        if (!files || !servers) return;
        let active = true;
        const read = async () => {
            try {
                const found = files.capabilities?.readonly ? [] : await discoverPackageScripts(files);
                if (active) setScripts(found);
            } catch {
                if (active) setScripts([]);
            }
        };
        void read();

        return () => {
            active = false;
        };
    }, [files, servers]);

    const suggestions = useMemo(
        () =>
            scripts
                ? suggestedScripts(
                      scripts,
                      (servers?.rows ?? []).map(row => row.server)
                  )
                : [],
        [scripts, servers?.rows]
    );

    const addScript = (name: string) => {
        if (!writeKey || inFlightWrites.has(writeKey) || !files || !servers) return;
        const script = suggestions.find(candidate => candidate.name === name);
        if (!script) return;

        inFlightWrites.set(writeKey, script.name);
        notifyWrites();
        onClose();
        const checkout = workspaceId ? transport.fileSystem(servers.key.projectId, folderId) : undefined;
        void savePackageScript(files, checkout, script)
            .then(() => serversOf(transport).refresh(servers.key))
            .catch(() => {
                toast.error({ title: m.desktop_conversation_could_not_add_script({ script: script.name }) });
            })
            .finally(() => {
                inFlightWrites.delete(writeKey);
                notifyWrites();
            });
    };

    const askAgent = (prompt: string) => {
        if (root && projectId) openCommandsDraft(root, projectId, place, prompt, binding?.uiProjectId);
        onClose();
    };

    const openFile = () => {
        onClose();
        void actions.addServer(isEmpty ? undefined : EDIT_LAUNCH_FILE_FAILURE);
    };

    return (
        <PopoverScroll>
            <Menu
                aria-label={m.desktop_workspace_edit_commands_and_links()}
                size="sm"
                autoFocus={autoFocus}
                disabledKeys={addingScript ? ['package-scripts'] : undefined}
                onAction={key => {
                    const id = String(key);
                    if (id === 'edit-file') openFile();
                    else if (id === 'detect') askAgent(LAUNCH_PROMPTS.detect);
                    else if (id === 'server') askAgent(LAUNCH_PROMPTS.server);
                    else if (id === 'command') askAgent(LAUNCH_PROMPTS.command);
                    else if (id === 'link') askAgent(LAUNCH_PROMPTS.link);
                }}
            >
                <MenuSection aria-label={m.desktop_git_ask_agent()}>
                    <MenuHeader>{m.desktop_git_ask_agent()}</MenuHeader>
                    <MenuItem
                        id="detect"
                        icon={<AiStar aria-hidden="true" />}
                        text={m.desktop_workspace_commands_detect()}
                    />
                    <MenuItem
                        id="server"
                        icon={<Server aria-hidden="true" />}
                        text={m.desktop_workspace_commands_add_server()}
                    />
                    <MenuItem
                        id="command"
                        icon={<TerminalSquare aria-hidden="true" />}
                        text={m.desktop_workspace_commands_add_command()}
                    />
                    <MenuItem
                        id="link"
                        icon={<Link aria-hidden="true" />}
                        text={m.desktop_workspace_commands_add_link()}
                    />
                </MenuSection>
                {suggestions.length > 0 && (
                    <>
                        <MenuSeparator />
                        <SubmenuTrigger>
                            <MenuItem
                                id="package-scripts"
                                icon={<Plus aria-hidden="true" />}
                                endAffix={<ChevronRight aria-hidden="true" />}
                                text={m.desktop_workspace_commands_add_from_package()}
                            />
                            <Popover spacing="xs">
                                <PopoverScroll maxHeight="18rem">
                                    <Menu
                                        aria-label={m.desktop_conversation_package_scripts()}
                                        size="sm"
                                        onAction={key => addScript(String(key))}
                                    >
                                        {suggestions.map(script => (
                                            <MenuItem
                                                key={script.name}
                                                id={script.name}
                                                icon={<Plus aria-hidden="true" />}
                                                text={script.name}
                                                description={`${script.manager} run ${script.name}`}
                                            />
                                        ))}
                                    </Menu>
                                </PopoverScroll>
                            </Popover>
                        </SubmenuTrigger>
                    </>
                )}
                <MenuSeparator />
                <MenuItem
                    id="edit-file"
                    icon={<CodeBraces aria-hidden="true" />}
                    text={m.desktop_workspace_commands_open_file()}
                />
            </Menu>
        </PopoverScroll>
    );
}

/** Button trigger opening the shared Edit menu for commands, servers, and links. */
export function CommandsEditTrigger({
    place,
    servers,
    actions,
    isEmpty,
    placement = 'bottom end',
    children,
}: {
    place: Place;
    servers: PlaceServers | undefined;
    actions: ServerActions;
    isEmpty?: boolean;
    placement?: PopoverProps['placement'];
    children: ReactNode | ((isOpen: boolean) => ReactNode);
}) {
    const [isOpen, setIsOpen] = useState(false);

    return (
        <MenuTrigger isOpen={isOpen} onOpenChange={setIsOpen}>
            {typeof children === 'function' ? children(isOpen) : children}
            <Popover placement={placement} spacing="xs" width={260}>
                <CommandsEditMenu
                    place={place}
                    servers={servers}
                    actions={actions}
                    isEmpty={isEmpty}
                    onClose={() => setIsOpen(false)}
                />
            </Popover>
        </MenuTrigger>
    );
}
