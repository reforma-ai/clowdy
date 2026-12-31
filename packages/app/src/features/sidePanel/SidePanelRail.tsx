import { Message } from '@clowdy/icons/14';
import { Settings } from '@clowdy/icons/16';
import { useRef } from 'react';

import { commandTooltip } from '../../hotkeys';
import { RailItem } from '../../shared/RailItem';
import { useFileDragHover } from '../../shared/useFileDragHover';
import { useRootStore } from '../../stores';
import { SETTINGS_COMMAND } from '../settings/commands';
import { SIDE_CHATS_COMMAND } from '../sideChats/commands';
import { sideChatsDot } from '../sideChats/sideChatsDot';
import { sideChatsOf } from '../sideChats/sideChatsStore';
import { CornerMascot } from './CornerMascot';
import { SIDE_PANEL_TAB_LABELS } from './commands';
import { panelPlaceTarget, panelTabBeforeAsk } from './infoSelection';
import { PanelTabItems } from './PanelTabItems';
import { railLabels } from './railLabelsPreference';
import styles from './SidePanelRail.module.css';
import { useSidePanel } from './useSidePanel';

import type { SidePanelTab } from '../../stores';

/** The panel tabs and Settings, with space above them for the title band. */
export function SidePanelRail({ showMascot = true }: { showMascot?: boolean }) {
    const root = useRootStore();
    const { available, railShown, open, tab: shown, toggleTab } = useSidePanel();
    const tabs = useRef<HTMLElement>(null);
    const sideChats = available && root.selectedProjectId ? sideChatsOf(root.selectedProjectId) : undefined;
    const askLabel = SIDE_PANEL_TAB_LABELS.sideChats;
    const askDot = sideChats && root.selectedProjectUi && sideChatsDot(root, root.selectedProjectUi);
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
        <div
            className={styles.rail}
            data-mascot-chrome=""
            data-rail-mascot={showMascot || undefined}
            data-side-rail-compact={!railLabels.shown || undefined}
        >
            {showMascot && <CornerMascot />}
            {available && (
                <nav ref={tabs} className={styles.tabs} aria-label="Panel tabs">
                    <PanelTabItems
                        showLabels={railLabels.shown}
                        current={open ? shown : undefined}
                        onPress={toggleTab}
                    />
                </nav>
            )}

            {available && sideChats && (
                <RailItem
                    className={styles.bottom}
                    id="side-chats-toggle"
                    label={askLabel}
                    ariaLabel={askDot ? `${askLabel}, ${askDot.label}` : askLabel}
                    dot={askDot}
                    icon={Message}
                    size={14}
                    showLabel={railLabels.shown}
                    current={sideChats.docked ? open && shown === 'sideChats' : sideChats.visible}
                    accent
                    tooltip={commandTooltip(askLabel, SIDE_CHATS_COMMAND)}
                    tooltipPlacement="left"
                    onPress={() => {
                        if (sideChats.docked) {
                            if (root.selectedProjectUi)
                                sideChats.rememberPanelTab(
                                    panelTabBeforeAsk(
                                        root.ui,
                                        panelPlaceTarget(root, root.selectedProject, root.selectedProjectUi)
                                            .activeProject,
                                        root.selectedProjectUi
                                    )
                                );
                            toggleTab('sideChats');
                        } else sideChats.toggle();
                    }}
                />
            )}
            <RailItem
                className={!available ? styles.bottom : undefined}
                label="Settings"
                ariaLabel="Settings"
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
