import { Checkbox, Commit, Globe, MergeInto, Message, Terminal } from '@clowdy/icons/14';
import { File, Folder, Info, Settings } from '@clowdy/icons/16';
import { useRef } from 'react';

import { commandTooltip } from '../../hotkeys';
import { RailItem } from '../../shared/RailItem';
import { useFileDragHover } from '../../shared/useFileDragHover';
import { useRootStore } from '../../stores';
import { SETTINGS_COMMAND } from '../settings/commands';
import { SIDE_CHATS_COMMAND } from '../sideChats/commands';
import { sideChatsOf } from '../sideChats/sideChatsStore';
import { alwaysShowInfo } from './alwaysShowInfo';
import { CornerMascot } from './CornerMascot';
import { SIDE_PANEL_TAB_LABELS, sidePanelTabCommand } from './commands';
import { panelTabBeforeAsk } from './infoSelection';
import { panelOrder } from './panelOrder';
import { railLabels } from './railLabelsPreference';
import styles from './SidePanelRail.module.css';
import { useChangesSummary } from './useChangesSummary';
import { useSidePanel } from './useSidePanel';

import type { SidePanelTab } from '../../stores';

/** The tab icons of the rail. Each icon is drawn at its own size: the 16 pack where it has the glyph, else the 14 pack, never scaled. */
const TABS = {
    info: { icon: Info, size: 16 },
    files: { icon: Folder, size: 16 },
    changes: { icon: Commit, size: 14 },
    docs: { icon: File, size: 16 },
    terminal: { icon: Terminal, size: 14 },
    tasks: { icon: Checkbox, size: 14 },
    browser: { icon: Globe, size: 14 },
    sideChats: { icon: Message, size: 14 },
} satisfies Record<SidePanelTab, { icon: typeof Folder; size: number }>;

/** The panel tabs and Settings, with space above them for the title band. */
export function SidePanelRail() {
    const root = useRootStore();
    const { available, railShown, open, tab: shown, toggleTab } = useSidePanel();
    const tabs = useRef<HTMLElement>(null);
    const changes = useChangesSummary();
    const sideChats = available && root.selectedProjectId ? sideChatsOf(root.selectedProjectId) : undefined;
    useFileDragHover(
        element => {
            const button = element.closest<HTMLElement>('[data-drag-hover-key]');
            return button && tabs.current?.contains(button) ? button.dataset.dragHoverKey : undefined;
        },
        key => {
            const tab = key as SidePanelTab;
            if (!open || tab !== shown) toggleTab(tab);
        }
    );

    if (!railShown) return null;

    return (
        <div className={styles.rail} data-mascot-chrome="" data-side-rail-compact={!railLabels.shown || undefined}>
            <CornerMascot />
            {available && (
                <nav ref={tabs} className={styles.tabs} aria-label="Panel tabs">
                    {panelOrder.order.map(tab => {
                        if (tab === 'info' && alwaysShowInfo.enabled) return null;
                        const label = SIDE_PANEL_TAB_LABELS[tab];
                        const current = open && tab === shown;
                        const hint = commandTooltip(label, sidePanelTabCommand(tab));
                        const details =
                            tab === 'changes' ? [changes?.stageLine, changes?.syncLine, changes?.uncommittedLine] : [];
                        const lines = details.filter(line => line !== undefined);

                        return (
                            <RailItem
                                key={tab}
                                label={label}
                                dragHoverKey={tab}
                                icon={tab === 'changes' && changes?.pullRequest ? MergeInto : TABS[tab].icon}
                                size={TABS[tab].size}
                                showLabel={railLabels.shown}
                                current={current}
                                accent
                                dot={tab === 'changes' ? changes?.dot : undefined}
                                tooltip={
                                    lines.length > 0 ? (
                                        <>
                                            {hint ?? label}
                                            {lines.map(line => (
                                                <span key={line} className={styles.detail}>
                                                    {line}
                                                </span>
                                            ))}
                                        </>
                                    ) : (
                                        hint
                                    )
                                }
                                tooltipPlacement="left"
                                onPress={() => toggleTab(tab)}
                            />
                        );
                    })}
                </nav>
            )}

            {available && sideChats && (
                <RailItem
                    className={styles.bottom}
                    id="side-chats-toggle"
                    label="Ask"
                    icon={Message}
                    size={14}
                    showLabel={railLabels.shown}
                    current={sideChats.docked ? open && shown === 'sideChats' : sideChats.visible}
                    accent
                    tooltip={commandTooltip('Ask', SIDE_CHATS_COMMAND)}
                    tooltipPlacement="left"
                    onPress={() => {
                        if (sideChats.docked) {
                            if (root.selectedProjectUi)
                                sideChats.rememberPanelTab(
                                    panelTabBeforeAsk(root.selectedProject, root.selectedProjectUi)
                                );
                            toggleTab('sideChats');
                        } else sideChats.toggle();
                    }}
                />
            )}
            <RailItem
                className={!available ? styles.bottom : undefined}
                label="Settings"
                icon={Settings}
                size={16}
                showLabel={railLabels.shown}
                current={root.ui.settingsOpen}
                accent
                tooltip={commandTooltip('Settings', SETTINGS_COMMAND)}
                tooltipPlacement="left"
                onPress={() => root.ui.openSettings()}
            />
        </div>
    );
}
