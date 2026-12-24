import { MergeInto, Message } from '@clowdy/icons/14';
import { Settings } from '@clowdy/icons/16';
import { observer } from 'mobx-react-lite';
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
import { panelPlaceTarget, panelTabBeforeAsk } from './infoSelection';
import { panelOrder } from './panelOrder';
import { railLabels } from './railLabelsPreference';
import styles from './SidePanelRail.module.css';
import { SIDE_PANEL_TAB_ICONS } from './tabIcons';
import { useChangesSummary } from './useChangesSummary';
import { useSidePanel } from './useSidePanel';
import { useTerminalSummary } from './useTerminalSummary';

import type { RefObject } from 'react';
import type { SidePanelTab } from '../../stores';

const RailPanelTabs = observer(function RailPanelTabs({
    tabsRef,
    open,
    shown,
    secondaryReady,
    toggleTab,
}: {
    tabsRef: RefObject<HTMLElement | null>;
    open: boolean;
    shown: SidePanelTab;
    secondaryReady: boolean;
    toggleTab: (tab: SidePanelTab) => void;
}) {
    const changes = useChangesSummary(secondaryReady);
    const terminal = useTerminalSummary(secondaryReady);

    return (
        <nav ref={tabsRef} className={styles.tabs} aria-label="Panel tabs">
            {panelOrder.order.map(tab => {
                if (tab === 'info' && alwaysShowInfo.enabled) return null;
                const label = SIDE_PANEL_TAB_LABELS[tab];
                const current = open && tab === shown;
                const hint = commandTooltip(label, sidePanelTabCommand(tab));
                const details =
                    tab === 'changes'
                        ? [changes?.stageLine, changes?.syncLine, changes?.uncommittedLine]
                        : tab === 'terminal'
                          ? [terminal?.detailLine]
                          : [];
                const lines = details.filter(line => line !== undefined);

                return (
                    <RailItem
                        key={tab}
                        label={label}
                        dragHoverKey={tab}
                        icon={tab === 'changes' && changes?.pullRequest ? MergeInto : SIDE_PANEL_TAB_ICONS[tab].icon}
                        size={SIDE_PANEL_TAB_ICONS[tab].size}
                        showLabel={railLabels.shown}
                        current={current}
                        accent
                        dot={tab === 'changes' ? changes?.dot : tab === 'terminal' ? terminal?.dot : undefined}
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
    );
});

/** The panel tabs and Settings, with space above them for the title band. */
export function SidePanelRail({ showMascot = true }: { showMascot?: boolean }) {
    const root = useRootStore();
    const { available, railShown, open, tab: shown, toggleTab } = useSidePanel();
    const tabs = useRef<HTMLElement>(null);
    const secondaryReady = typeof root.secondaryDataReady === 'boolean' ? root.secondaryDataReady : true;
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
        <div
            className={styles.rail}
            data-mascot-chrome=""
            data-rail-mascot={showMascot || undefined}
            data-side-rail-compact={!railLabels.shown || undefined}
        >
            {showMascot && <CornerMascot />}
            {available && (
                <RailPanelTabs
                    tabsRef={tabs}
                    open={open}
                    shown={shown}
                    secondaryReady={secondaryReady}
                    toggleTab={toggleTab}
                />
            )}

            {available && sideChats && (
                <RailItem
                    className={styles.bottom}
                    id="side-chats-toggle"
                    label={SIDE_PANEL_TAB_LABELS.sideChats}
                    ariaLabel={SIDE_PANEL_TAB_LABELS.sideChats}
                    icon={Message}
                    size={14}
                    showLabel={railLabels.shown}
                    current={sideChats.docked ? open && shown === 'sideChats' : sideChats.visible}
                    accent
                    tooltip={commandTooltip(SIDE_PANEL_TAB_LABELS.sideChats, SIDE_CHATS_COMMAND)}
                    tooltipPlacement="left"
                    onPress={() => {
                        if (sideChats.docked) {
                            if (root.selectedProjectUi)
                                sideChats.rememberPanelTab(
                                    panelTabBeforeAsk(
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
