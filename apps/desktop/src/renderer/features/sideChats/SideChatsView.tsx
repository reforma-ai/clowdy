import { Button } from '@clowdy/components/Button';
import { Menu, MenuItem, MenuTrigger } from '@clowdy/components/List';
import { PanelEmptyState, PanelLoadingState } from '@clowdy/components/Panel';
import { Popover, PopoverScroll } from '@clowdy/components/Popover';
import { Spinner } from '@clowdy/components/Spinner';
import { Tab, TabStrip } from '@clowdy/components/TabStrip';
import { Close, Message } from '@clowdy/icons/14';
import { Dock, Plus, Undock } from '@clowdy/icons/16';
import { useEffect, useRef } from 'react';

import { useProjectState, useRootStore } from '../../stores';
import { resolveSelection, visibleChats } from '../agents/agentTree';
import { ChatView } from '../chats/ChatView';
import styles from './SideChatsView.module.css';
import { sideChatsOf } from './sideChatsStore';
import { startBlankSideChat } from './startSideChat';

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
    const attempted = useRef(false);
    const store = sideChatsOf(project.id);
    const ui = root.ui.forProject(project.id);
    const source = resolveSelection(
        project.chats,
        visibleChats([...project.chats.values()], ui.chatOrder),
        project.runs,
        ui.chatId,
        ui.runId,
        ui.draft
    ).chat;
    const waitingForWorktree = !!source?.workspace && !source.workspace.ready;
    useEffect(() => {
        if (store.selected) attempted.current = false;
        else if (waitingForWorktree) attempted.current = false;
        else if (!store.pending && !attempted.current) {
            attempted.current = true;
            void startBlankSideChat(root, project.id);
        }
    }, [store.selected, store.pending, root, project.id, waitingForWorktree]);
    const chat = store.selected ? project.chats.get(store.selected) : undefined;
    const closed = store.chats.flatMap(id => {
        const item = project.chats.get(id);
        return item && item.archivedAt === undefined && !store.tabs.includes(id) ? [item] : [];
    });
    return (
        <div className={styles.view}>
            <TabStrip
                aria-label="Side chats"
                afterTabs={
                    <div className={styles.afterTabs}>
                        {store.pending > 0 && <Spinner size="xs" aria-label="Opening side chat" />}
                        <MenuTrigger>
                            <Button
                                className={styles.add}
                                variant="filling"
                                color="secondary"
                                size="sm"
                                iconOnly
                                aria-label="New or reopen side chat"
                                tooltip="New or reopen side chat"
                                tooltipPlacement="bottom"
                            >
                                <Plus />
                            </Button>
                            <Popover placement="bottom start" spacing="xs" width={240}>
                                <PopoverScroll maxHeight={360}>
                                    <Menu
                                        aria-label="Closed side chats"
                                        size="sm"
                                        onAction={key => {
                                            if (key === 'new') {
                                                void startBlankSideChat(root, project.id);
                                                return;
                                            }
                                            const item = project.chats.get(String(key));
                                            if (item && item.archivedAt === undefined) store.add(item.id);
                                        }}
                                    >
                                        <MenuItem id="new" text="New side chat" icon={<Plus />} />
                                        {closed.map(item => (
                                            <MenuItem key={item.id} id={item.id} text={item.title} icon={<Message />} />
                                        ))}
                                    </Menu>
                                </PopoverScroll>
                            </Popover>
                        </MenuTrigger>
                    </div>
                }
                end={
                    <div className={styles.actions}>
                        <Button
                            variant="filling"
                            color="secondary"
                            size="sm"
                            iconOnly
                            aria-label={docked ? 'Undock side chats' : 'Dock side chats'}
                            tooltip={docked ? 'Undock side chats' : 'Dock side chats'}
                            onPress={onDock}
                        >
                            {docked ? <Undock /> : <Dock />}
                        </Button>
                        <Button
                            variant="filling"
                            color="secondary"
                            size="sm"
                            iconOnly
                            aria-label="Close side chats"
                            tooltip="Close side chats"
                            onPress={onClose}
                        >
                            <Close />
                        </Button>
                    </div>
                }
            >
                {store.tabs.map(id => {
                    const tab = project.chats.get(id);
                    const label = tab?.title ?? 'Side chat';
                    return (
                        <Tab
                            key={id}
                            label={label}
                            icon={<Message />}
                            active={store.selected === id}
                            closeLabel={`Close ${label}`}
                            onSelect={() => store.select(id)}
                            onClose={() => store.close(id)}
                        />
                    );
                })}
            </TabStrip>
            {chat ? (
                <ChatView key={chat.id} chat={chat} sideChat />
            ) : store.pending || (!store.selected && waitingForWorktree) ? (
                <PanelLoadingState />
            ) : store.selected ? (
                <PanelEmptyState title="Chat unavailable" description="Close this tab to remove it from the list" />
            ) : closed.length > 0 ? (
                <PanelEmptyState title="No open side chats" description="Use + to create or reopen a chat" />
            ) : (
                <PanelEmptyState title="No side chats" description="Use + to start a new chat" />
            )}
        </div>
    );
}
