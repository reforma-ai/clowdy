import { MergeInto } from '@clowdy/icons/14';
import { observer } from 'mobx-react-lite';

import { commandTooltip } from '../../hotkeys';
import { RailItem } from '../../shared/RailItem';
import { useRootStore } from '../../stores';
import { InfoPanelMenu, useInfoPanelMenu } from '../chats/InfoPanelMenu';
import { SIDE_PANEL_TAB_LABELS, sidePanelTabCommand } from './commands';
import styles from './PanelTabItems.module.css';
import { visiblePanelTabs } from './panelOrder';
import { SIDE_PANEL_TAB_ICONS } from './tabIcons';
import { useChangesSummary } from './useChangesSummary';
import { useTerminalSummary } from './useTerminalSummary';

import type { SidePanelTab } from '../../stores';

/** The items of the tools the window has, in the person's order, with the dots and details of Changes and Terminal: the rail of a wide window and the bar of a phone are made of them. */
export const PanelTabItems = observer(function PanelTabItems({
    current,
    showLabels,
    onPress,
}: {
    /** The tab on show, none while the panel is shut. */
    current: SidePanelTab | undefined;
    showLabels: boolean;
    onPress: (tab: SidePanelTab) => void;
}) {
    const { ui, secondaryDataReady } = useRootStore();
    const changes = useChangesSummary(secondaryDataReady);
    const terminal = useTerminalSummary(secondaryDataReady);
    const infoMenu = useInfoPanelMenu();

    const items = visiblePanelTabs(ui).map(tab => {
        const label = SIDE_PANEL_TAB_LABELS[tab];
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
                showLabel={showLabels}
                current={tab === current}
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
                onPress={() => onPress(tab)}
                {...(tab === 'info' && infoMenu.triggerProps)}
            />
        );
    });

    return (
        <>
            {items}
            {infoMenu.isOpen && <InfoPanelMenu contextMenu={infoMenu} />}
        </>
    );
});
