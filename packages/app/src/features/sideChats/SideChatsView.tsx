import { Button } from '@clowdy/components/Button';
import { Menu, MenuItem, MenuTrigger } from '@clowdy/components/List';
import { PanelEmptyState, PanelLoadingState } from '@clowdy/components/Panel';
import { Popover, PopoverScroll } from '@clowdy/components/Popover';
import { Spinner } from '@clowdy/components/Spinner';
import { Tab, TabStrip } from '@clowdy/components/TabStrip';
import * as m from '@clowdy/i18n/messages';
import { Close, Message } from '@clowdy/icons/14';
import { Dock, Plus, Undock } from '@clowdy/icons/16';
import { useEffect, useRef } from 'react';

import { PlaceTransportProvider } from '../../daemon/usePlaceTransport';
import { ProjectProvider, type ProjectState, useProjectState, useRootStore } from '../../stores';
import { WorkspaceBindingProvider, workspaceBinding } from '../../stores/WorkspaceBinding';
import { ChatView } from '../chats/ChatView';
import { useCloseTarget } from '../sidePanel/closeTarget';
import { closeWithLastTab } from '../sidePanel/closeWithLastTab';
import { closeSideChat } from './closeSideChat';
import { EmptyAsk } from './EmptyAsk';
import styles from './SideChatsView.module.css';
import { isSideChat, sideChatsOf } from './sideChatsStore';
import { startBlankSideChat } from './startSideChat';

import type { Chat } from '@clowdy/protocol';
import type { DaemonProjectBinding } from '../../stores/RootStore';

interface TabTarget {
    project: ProjectState;
    binding?: DaemonProjectBinding;
}

export function SideChatsView({
    docked,
    onDock,
    onClose,
}: {
    docked: boolean;
    onDock: () => void;
    onClose: () => void;
}) {
    const project = useProjectState();
    const root = useRootStore();
    const uiProjectId = root.uiProjectIdFor(project.id);
    const store = sideChatsOf(uiProjectId);
    const bindings = root.projectBindings(uiProjectId);
    const targets: TabTarget[] = [];
    for (const binding of bindings) {
        if (binding.state) targets.push({ project: binding.state, binding });
    }
    if (!targets.some(target => target.project === project)) targets.push({ project });
    const ownerOf = (chatId: string) => targets.find(target => target.project.chats.has(chatId));
    const selectedTarget = store.selected ? ownerOf(store.selected) : undefined;
    const chat = store.selected ? selectedTarget?.project.chats.get(store.selected) : undefined;
    const chatProject = selectedTarget?.project ?? project;
    const seenClosed = new Set<string>();
    const closed: Chat[] = [];
    for (const target of targets) {
        for (const item of target.project.chats.values()) {
            if (
                isSideChat(item) &&
                item.archivedAt === undefined &&
                !store.tabs.includes(item.id) &&
                !seenClosed.has(item.id)
            ) {
                seenClosed.add(item.id);
                closed.push(item);
            }
        }
    }
    const view = useRef<HTMLDivElement>(null);
    const run = chat?.orchestratorRunId ? chatProject.runs.get(chat.orchestratorRunId) : undefined;
    const ui = root.selectedProjectUi;
    const daemonId =
        selectedTarget?.binding?.daemonId ??
        (chat ? root.resolveDaemonId({ projectId: chat.projectId, chatId: chat.id }) : undefined);
    const chatCompletions = root.activity.chatCompletionsForDaemon(daemonId);
    const visible =
        root.selectedProjectId === uiProjectId &&
        store.visible &&
        root.showsProjectScreen &&
        !root.ui.settingsOpen &&
        (!docked || (!!ui?.sidePanelOpen && ui.sidePanelTab === 'sideChats')) &&
        !!chat &&
        chat.archivedAt === undefined &&
        store.tabs.includes(chat.id);
    useEffect(() => {
        if (!visible || !chat || !ui) return;
        const doc = view.current?.ownerDocument ?? document;
        const win = doc.defaultView;
        const markSeen = () => {
            const focused = doc.visibilityState === 'visible' && doc.hasFocus();
            store.setFocused(focused);
            if (!focused) return;
            ui.markChatCompletionSeen(chat, run, chatCompletions);
            if (chat.intermediateReply)
                ui.markChatCompletionSeen(
                    { id: `reply:${chat.id}`, projectId: chat.projectId, completion: chat.intermediateReply },
                    undefined,
                    true
                );
        };
        markSeen();
        win?.addEventListener('focus', markSeen);
        const blur = () => store.setFocused(false);
        win?.addEventListener('blur', blur);
        doc.addEventListener('visibilitychange', markSeen);
        return () => {
            store.setFocused(false);
            win?.removeEventListener('blur', blur);
            win?.removeEventListener('focus', markSeen);
            doc.removeEventListener('visibilitychange', markSeen);
        };
    }, [visible, chat, run, ui, store, chatCompletions]);

    // A chat archived elsewhere, on another device or from its own menu, takes its tab with it.
    const archivedTabs = store.tabs
        .filter(id => ownerOf(id)?.project.chats.get(id)?.archivedAt !== undefined)
        .join('\n');
    useEffect(() => {
        if (archivedTabs) for (const id of archivedTabs.split('\n')) store.close(id);
    }, [archivedTabs, store]);

    const closeTab = (id: string) => {
        void closeSideChat(root, store, ownerOf(id)?.project, id);
        if (store.tabs.length === 0 && closeWithLastTab.enabled) onClose();
    };

    useCloseTarget(view, {
        close: () => {
            if (store.selected) closeTab(store.selected);
            else onClose();
        },
    });

    return (
        <div ref={view} className={styles.view}>
            <TabStrip
                aria-label={m.desktop_conversation_ask()}
                afterTabs={
                    <div className={styles.afterTabs}>
                        {store.pending > 0 && <Spinner size="xs" aria-label={m.desktop_conversation_opening_chat()} />}
                        {(store.tabs.length > 0 || closed.length > 0) && (
                            <MenuTrigger>
                                <Button
                                    className={styles.add}
                                    variant="filling"
                                    color="secondary"
                                    size="sm"
                                    iconOnly
                                    aria-label={m.desktop_conversation_new_or_reopen_chat()}
                                    tooltip={m.desktop_conversation_new_or_reopen_chat()}
                                    tooltipPlacement="bottom"
                                >
                                    <Plus />
                                </Button>
                                <Popover placement="bottom start" spacing="xs" width={240}>
                                    <PopoverScroll maxHeight={360}>
                                        <Menu
                                            aria-label={m.desktop_conversation_closed_chats()}
                                            size="sm"
                                            onAction={key => {
                                                if (key === 'new') {
                                                    void startBlankSideChat(root, project.id);
                                                    return;
                                                }
                                                const item = ownerOf(String(key))?.project.chats.get(String(key));
                                                if (item && item.archivedAt === undefined) store.add(item.id);
                                            }}
                                        >
                                            {store.tabs.length > 0 && (
                                                <MenuItem
                                                    id="new"
                                                    text={m.desktop_conversation_new_chat()}
                                                    icon={<Plus />}
                                                />
                                            )}
                                            {closed.map(item => (
                                                <MenuItem
                                                    key={item.id}
                                                    id={item.id}
                                                    text={item.title}
                                                    icon={<Message />}
                                                />
                                            ))}
                                        </Menu>
                                    </PopoverScroll>
                                </Popover>
                            </MenuTrigger>
                        )}
                    </div>
                }
                end={
                    <div className={styles.actions}>
                        <Button
                            variant="filling"
                            color="secondary"
                            size="sm"
                            iconOnly
                            aria-label={docked ? 'Undock Ask' : 'Dock Ask'}
                            tooltip={docked ? 'Undock Ask' : 'Dock Ask'}
                            onPress={onDock}
                        >
                            {docked ? <Undock /> : <Dock />}
                        </Button>
                        <Button
                            variant="filling"
                            color="secondary"
                            size="sm"
                            iconOnly
                            aria-label={m.desktop_conversation_close_ask()}
                            tooltip={m.desktop_conversation_close_ask()}
                            onPress={onClose}
                        >
                            <Close />
                        </Button>
                    </div>
                }
            >
                {store.tabs.map(id => {
                    const tab = ownerOf(id)?.project.chats.get(id);
                    const label = tab?.title ?? 'Chat';
                    return (
                        <Tab
                            key={id}
                            label={label}
                            icon={<Message />}
                            active={store.selected === id}
                            closeLabel={`Close ${label}`}
                            onSelect={() => store.select(id)}
                            onClose={() => closeTab(id)}
                        />
                    );
                })}
            </TabStrip>
            {chat ? (
                selectedTarget?.binding ? (
                    <ProjectProvider value={selectedTarget.project}>
                        <WorkspaceBindingProvider
                            value={workspaceBinding(
                                root,
                                uiProjectId,
                                selectedTarget.binding,
                                selectedTarget.binding.status !== 'connected'
                                    ? selectedTarget.binding.daemonId
                                    : undefined
                            )}
                        >
                            <PlaceTransportProvider value={selectedTarget.binding.transport}>
                                <ChatView key={chat.id} chat={chat} sideChat />
                            </PlaceTransportProvider>
                        </WorkspaceBindingProvider>
                    </ProjectProvider>
                ) : (
                    <ProjectProvider value={chatProject}>
                        <ChatView key={chat.id} chat={chat} sideChat />
                    </ProjectProvider>
                )
            ) : store.pending ? (
                <PanelLoadingState />
            ) : store.selected ? (
                <PanelEmptyState
                    title={m.desktop_conversation_chat_unavailable()}
                    description={m.desktop_conversation_close_this_tab_to_remove_it_from_the_list()}
                />
            ) : (
                <EmptyAsk key={project.id} />
            )}
        </div>
    );
}
