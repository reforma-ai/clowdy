import { Button } from '@clowdy/components/Button';
import { Menu, MenuItem, MenuTrigger } from '@clowdy/components/List';
import { PanelEmptyState, PanelLoadingState } from '@clowdy/components/Panel';
import { Popover, PopoverScroll } from '@clowdy/components/Popover';
import { Spinner } from '@clowdy/components/Spinner';
import { Tab, TabStrip } from '@clowdy/components/TabStrip';
import { Close, Message, PinBordered } from '@clowdy/icons/14';
import { Plus } from '@clowdy/icons/16';

import { useProjectState } from '../../stores';
import { ChatView } from '../chats/ChatView';
import styles from './SideChatsView.module.css';
import { sideChatsOf } from './sideChatsStore';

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
    const store = sideChatsOf(project.id);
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
                                isDisabled={closed.length === 0}
                                aria-label="Reopen side chat"
                                tooltip={closed.length ? 'Reopen side chat' : 'No closed side chats'}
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
                                            const item = project.chats.get(String(key));
                                            if (item && item.archivedAt === undefined) store.add(item.id);
                                        }}
                                    >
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
                            <PinBordered />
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
            ) : store.pending ? (
                <PanelLoadingState />
            ) : store.selected ? (
                <PanelEmptyState title="Chat unavailable" description="Close this tab to remove it from the list" />
            ) : closed.length > 0 ? (
                <PanelEmptyState
                    title="No open side chats"
                    description="Use + to reopen one or select text to start a new chat"
                />
            ) : (
                <PanelEmptyState title="No side chats" description="Select text in a chat to start one" />
            )}
        </div>
    );
}
