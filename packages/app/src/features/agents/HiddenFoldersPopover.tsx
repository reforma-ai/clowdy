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
import { Eye, EyeOff, Folder } from '@clowdy/icons/14';
import { observer } from 'mobx-react-lite';
import { useEffect, useRef, useState } from 'react';

import { StatusDot } from '../../shared';
import { useProjectState, useProjectUi, useRootStore } from '../../stores';
import { DeviceIcon } from '../backends/DeviceIcon';
import { ChatIcon, ChatStatus } from './ChatIcon';
import { chatListPreferences } from './chatListPreferences';
import styles from './HiddenFoldersPopover.module.css';
import {
    collectHiddenFolders,
    type HiddenDeviceItem,
    type HiddenDeviceSection,
    type HiddenFolderChat,
    showsDeviceHeader,
} from './hiddenFoldersView';

const DEVICE_PREFIX = '@hidden-device-item:';
const FOLDER_PREFIX = '@hidden-folder:';
const CHAT_PREFIX = '@hidden-chat:';
const LIST_WIDTH = 280;

/** Trigger at the bottom of the list (at its end, or on a phone after the archive) + popover listing hidden devices and hidden folders, with unhide buttons and open chats inside. */
export const HiddenFoldersButton = observer(function HiddenFoldersButton({ size = 'sm' }: { size?: 'sm' | 'md' }) {
    const root = useRootStore();
    const spaceProject = useProjectState();
    const ui = useProjectUi();
    const triggerRef = useRef<HTMLButtonElement>(null);
    const [isOpen, setIsOpen] = useState(false);

    const bindings = root.projectBindings(spaceProject.id);
    const machineChoices = root.spaceMachineChoices(spaceProject.id);

    const { devices, sections, activityTone, activityLive, totalFolders, totalHidden } = collectHiddenFolders({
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
        if (isOpen && totalHidden === 0) setIsOpen(false);
    }, [isOpen, totalHidden]);

    if (totalHidden === 0) return null;

    const triggerLabel =
        devices.length > 0 && totalFolders > 0
            ? m.desktop_space_hidden_items()
            : devices.length > 0
              ? m.desktop_space_hidden_devices()
              : m.desktop_space_hidden_folders();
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
    const ariaLabel = activityLabel ? `${triggerLabel}, ${activityLabel}` : triggerLabel;

    return (
        <>
            <Button
                ref={triggerRef}
                iconOnly
                size={size}
                variant="filling"
                color="secondary"
                className={styles.trigger}
                aria-label={ariaLabel}
                tooltip={triggerLabel}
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
                placement={size === 'md' ? 'top start' : 'top end'}
                spacing="xs"
                width={LIST_WIDTH}
            >
                <HiddenFoldersList
                    devices={devices}
                    sections={sections}
                    label={triggerLabel}
                    onClose={() => setIsOpen(false)}
                />
            </Popover>
        </>
    );
});

const HiddenFoldersList = observer(function HiddenFoldersList({
    devices,
    sections,
    label,
    onClose,
}: {
    devices: readonly HiddenDeviceItem[];
    sections: readonly HiddenDeviceSection[];
    label: string;
    onClose: () => void;
}) {
    const root = useRootStore();
    const spaceProject = useProjectState();
    const ui = useProjectUi();
    const showWorkProgress = chatListPreferences.showWorkProgress;

    const deviceEntryId = (daemonId: string) => `${DEVICE_PREFIX}${encodeURIComponent(daemonId)}`;
    const folderEntryId = (daemonId: string, folderId: string) =>
        `${FOLDER_PREFIX}${encodeURIComponent(daemonId)}\0${folderId}`;
    const chatEntryId = (daemonId: string, chatId: string) =>
        `${CHAT_PREFIX}${encodeURIComponent(daemonId)}\0${chatId}`;

    const folderLookup = new Map<string, { section: HiddenDeviceSection; index: number }>();
    const chatLookup = new Map<string, { chatId: string }>();
    for (const device of devices) {
        for (const entry of device.chats) {
            chatLookup.set(chatEntryId(device.daemonId, entry.chat.id), { chatId: entry.chat.id });
        }
    }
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
                daemonId: section.daemonId,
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

    const renderChatRow = (daemonId: string, entry: HiddenFolderChat) => (
        <GridListItem
            key={chatEntryId(daemonId, entry.chat.id)}
            id={chatEntryId(daemonId, entry.chat.id)}
            text={entry.chat.title}
            icon={<ChatIcon chat={entry.chat} run={entry.run} threads={entry.threads} showStatus={false} />}
            className={styles.chatRow}
            endAffix={
                entry.tone || entry.agentsInside > 0 ? (
                    <ChatStatus
                        run={entry.run}
                        threads={entry.threads}
                        threadsAutoAnswer={entry.threadsAutoAnswer}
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
    );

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
            ...item.chats.map(entry => renderChatRow(section.daemonId, entry)),
        ]);

    const hasBoth = devices.length > 0 && sections.length > 0;

    return (
        <PopoverScroll>
            <GridList aria-label={label} size="sm" className={styles.list} onAction={key => handleAction(String(key))}>
                {devices.length > 0 && (
                    <GridListSection
                        key="@hidden-devices"
                        id="@hidden-devices"
                        aria-label={m.desktop_space_hidden_devices()}
                    >
                        <GridListHeader>{m.desktop_space_hidden_devices()}</GridListHeader>
                        {devices.flatMap(device => [
                            <GridListItem
                                key={deviceEntryId(device.daemonId)}
                                id={deviceEntryId(device.daemonId)}
                                text={device.machineName}
                                icon={<DeviceIcon daemonId={device.daemonId} size={14} />}
                                className={styles.deviceRow}
                                endAffix={
                                    <RowControls>
                                        <RowActionButton
                                            className={styles.unhideButton}
                                            icon={<Eye />}
                                            label={m.desktop_space_device_show()}
                                            onPress={() =>
                                                root.setDeviceHidden(spaceProject.id, device.daemonId, false)
                                            }
                                        />
                                    </RowControls>
                                }
                            >
                                <span className={styles.title}>{device.machineName}</span>
                            </GridListItem>,
                            ...device.chats.map(entry => renderChatRow(device.daemonId, entry)),
                        ])}
                    </GridListSection>
                )}
                {sections.map((section, index) => {
                    const showDivider = hasBoth && index === 0;
                    if (!showsDeviceHeader(root.cloudOnly, section)) {
                        if (!showDivider) return renderFolderRows(section);
                        return (
                            <GridListSection
                                key={`@hidden-folders:${section.daemonId}`}
                                id={`@hidden-folders:${section.daemonId}`}
                                className={styles.dividedSection}
                                aria-label={m.desktop_space_hidden_folders()}
                            >
                                <GridListHeader>{m.desktop_space_hidden_folders()}</GridListHeader>
                                {renderFolderRows(section)}
                            </GridListSection>
                        );
                    }
                    return (
                        <GridListSection
                            key={`@hidden-device:${section.daemonId}`}
                            id={`@hidden-device:${section.daemonId}`}
                            className={showDivider ? styles.dividedSection : undefined}
                            aria-label={section.machineName}
                        >
                            <GridListHeader className={showDivider ? styles.groupedHeader : undefined}>
                                {showDivider && (
                                    <span className={styles.groupLabel}>{m.desktop_space_hidden_folders()}</span>
                                )}
                                <span className={styles.deviceHeader}>
                                    <DeviceIcon daemonId={section.daemonId} size={12} className={styles.deviceIcon} />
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
