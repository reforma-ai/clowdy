import { Button } from '@clowdy/components/Button';
import {
    GridList,
    GridListHeader,
    GridListItem,
    GridListSection,
    RowActionButton,
    RowControls,
} from '@clowdy/components/List';
import { Popover, PopoverScroll } from '@clowdy/components/Popover';
import * as m from '@clowdy/i18n/messages';
import { Eye, EyeOff, Folder, Server } from '@clowdy/icons/14';
import { OsWindows } from '@clowdy/icons/assets';
import { Apple } from '@clowdy/icons/logo';
import { observer } from 'mobx-react-lite';
import { useEffect, useRef, useState } from 'react';

import { StatusDot } from '../../shared';
import { useProjectState, useProjectUi, useRootStore } from '../../stores';
import { ChatIcon, ChatStatus } from './ChatIcon';
import { chatListPreferences } from './chatListPreferences';
import styles from './HiddenFoldersPopover.module.css';
import { collectHiddenFolders, type HiddenDeviceSection } from './hiddenFoldersView';

const FOLDER_PREFIX = '@hidden-folder:';
const CHAT_PREFIX = '@hidden-chat:';
const LIST_WIDTH = 280;

/** Bottom-left trigger + popover listing hidden folders grouped by device, with unhide buttons and open chats inside. */
export const HiddenFoldersButton = observer(function HiddenFoldersButton() {
    const root = useRootStore();
    const spaceProject = useProjectState();
    const ui = useProjectUi();
    const triggerRef = useRef<HTMLButtonElement>(null);
    const [isOpen, setIsOpen] = useState(false);

    const bindings = typeof root.projectBindings === 'function' ? root.projectBindings(spaceProject.id) : undefined;
    const machineChoices =
        typeof root.spaceMachineChoices === 'function' ? root.spaceMachineChoices(spaceProject.id) : undefined;

    const { sections, activityTone, activityLive, totalFolders } = collectHiddenFolders({
        root,
        spaceProject,
        ui,
        bindings,
        machineChoices,
    });

    useEffect(() => {
        setIsOpen(false);
    }, [spaceProject.id]);

    useEffect(() => {
        if (isOpen && totalFolders === 0) setIsOpen(false);
    }, [isOpen, totalFolders]);

    if (totalFolders === 0) return null;

    const activityLabel =
        activityTone === 'accent'
            ? m.desktop_conversation_waiting_for_you()
            : activityTone === 'danger'
              ? m.desktop_conversation_chat_failed()
              : activityTone === 'success'
                ? m.desktop_conversation_agents_working()
                : activityTone === 'warning'
                  ? m.desktop_conversation_unseen_completed_chats()
                  : activityTone === 'neutral'
                    ? m.desktop_status_queued()
                    : undefined;
    const ariaLabel = activityLabel
        ? `${m.desktop_space_hidden_folders()}, ${activityLabel}`
        : m.desktop_space_hidden_folders();

    return (
        <>
            <Button
                ref={triggerRef}
                iconOnly
                size="xs"
                variant="filling"
                color="secondary"
                className={styles.trigger}
                aria-label={ariaLabel}
                tooltip={m.desktop_space_hidden_folders()}
                data-hidden-folders-trigger
                data-open={isOpen || undefined}
                onPress={() => setIsOpen(open => !open)}
            >
                <span className={styles.triggerIcon}>
                    <EyeOff aria-hidden="true" />
                    {activityTone && (
                        <StatusDot
                            tone={activityTone}
                            status={activityLive ? 'running' : undefined}
                            size="sm"
                            className={styles.activityDot}
                        />
                    )}
                </span>
            </Button>
            <Popover
                triggerRef={triggerRef}
                isOpen={isOpen}
                onOpenChange={setIsOpen}
                placement="top start"
                spacing="xs"
                width={LIST_WIDTH}
            >
                <HiddenFoldersList sections={sections} onClose={() => setIsOpen(false)} />
            </Popover>
        </>
    );
});

const HiddenFoldersList = observer(function HiddenFoldersList({
    sections,
    onClose,
}: {
    sections: readonly HiddenDeviceSection[];
    onClose: () => void;
}) {
    const root = useRootStore();
    const spaceProject = useProjectState();
    const ui = useProjectUi();
    const showDeviceHeaders =
        Boolean(root.cloudOnly) || sections.length > 1 || sections.some(section => !section.isLocal);
    const showWorkProgress = chatListPreferences.showWorkProgress;

    const folderEntryId = (daemonId: string, folderId: string) =>
        `${FOLDER_PREFIX}${encodeURIComponent(daemonId)}\0${folderId}`;
    const chatEntryId = (daemonId: string, chatId: string) =>
        `${CHAT_PREFIX}${encodeURIComponent(daemonId)}\0${chatId}`;

    const folderLookup = new Map<string, { section: HiddenDeviceSection; index: number }>();
    const chatLookup = new Map<string, { chatId: string }>();
    for (const section of sections) {
        section.folders.forEach((item, index) => {
            folderLookup.set(folderEntryId(section.daemonId, item.folder.id), { section, index });
            for (const entry of item.chats) {
                chatLookup.set(chatEntryId(section.daemonId, entry.chat.id), { chatId: entry.chat.id });
            }
        });
    }

    const handleAction = (key: string) => {
        const folderHit = folderLookup.get(key);
        if (folderHit) {
            const { section, index } = folderHit;
            const item = section.folders[index]!;
            ui.openCheckout({
                folder: item.folder,
                title: item.name,
                daemonId: section.isLocal ? null : section.daemonId,
            });
            onClose();
            return;
        }
        const chatHit = chatLookup.get(key);
        if (chatHit) {
            ui.openChat(chatHit.chatId);
            onClose();
        }
    };

    const renderFolderRows = (section: HiddenDeviceSection) =>
        section.folders.flatMap(item => [
            <GridListItem
                key={folderEntryId(section.daemonId, item.folder.id)}
                id={folderEntryId(section.daemonId, item.folder.id)}
                text={item.name}
                icon={<Folder aria-hidden="true" />}
                className={styles.folderRow}
                endAffix={
                    <RowControls>
                        <RowActionButton
                            className={styles.unhideButton}
                            icon={<Eye />}
                            label={m.desktop_space_folder_show()}
                            onPress={() => root.setFolderHidden(spaceProject.id, section.daemonId, item.keys, false)}
                        />
                    </RowControls>
                }
            >
                <span className={styles.title}>{item.name}</span>
            </GridListItem>,
            ...item.chats.map(entry => (
                <GridListItem
                    key={chatEntryId(section.daemonId, entry.chat.id)}
                    id={chatEntryId(section.daemonId, entry.chat.id)}
                    text={entry.chat.title}
                    icon={<ChatIcon chat={entry.chat} run={entry.run} threads={entry.threads} showStatus={false} />}
                    className={styles.chatRow}
                    endAffix={
                        entry.tone || entry.agentsInside > 0 ? (
                            <ChatStatus
                                run={entry.run}
                                threads={entry.threads}
                                agentsInside={entry.agentsInside}
                                unread={entry.unread}
                                showWorkProgress={showWorkProgress}
                                className={styles.chatStatus}
                            />
                        ) : undefined
                    }
                >
                    <span className={styles.title}>{entry.chat.title}</span>
                </GridListItem>
            )),
        ]);

    return (
        <PopoverScroll>
            <GridList
                aria-label={m.desktop_space_hidden_folders()}
                size="sm"
                className={styles.list}
                onAction={key => handleAction(String(key))}
            >
                {sections.map(section => {
                    const DeviceIcon =
                        section.platform === 'darwin' ? Apple : section.platform === 'windows' ? OsWindows : Server;
                    if (!showDeviceHeaders) return renderFolderRows(section);
                    return (
                        <GridListSection
                            key={`@hidden-device:${section.daemonId}`}
                            id={`@hidden-device:${section.daemonId}`}
                            aria-label={section.machineName}
                        >
                            <GridListHeader>
                                <span className={styles.deviceHeader}>
                                    <DeviceIcon size={12} className={styles.deviceIcon} aria-hidden="true" />
                                    <span className={styles.deviceName}>{section.machineName}</span>
                                </span>
                            </GridListHeader>
                            {renderFolderRows(section)}
                        </GridListSection>
                    );
                })}
            </GridList>
        </PopoverScroll>
    );
});
