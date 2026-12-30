import { PanelEmptyState, PanelHeader, PanelLoadingState } from '@clowdy/components/Panel';
import { Scrollable } from '@clowdy/components/Scrollable';
import * as m from '@clowdy/i18n/messages';
import { useLayoutEffect, useRef } from 'react';

import { useChatStream, useOptionalRootStore, useProjectState, useProjectUi } from '../../stores';
import { isInfoPinned } from '../sidePanel/alwaysShowInfo';
import { ClosePanelButton } from '../sidePanel/ClosePanelButton';
import { hasInfoTarget, infoChat } from '../sidePanel/infoSelection';
import { InfoPanelMenu, useInfoPanelMenu } from './InfoPanelMenu';
import styles from './InfoTab.module.css';
import { infoPanelPreferences } from './infoPanelPreferences';
import { SummaryContext } from './SummaryBlocks';
import { SummaryContent } from './SummaryContent';
import { ComposerBannerVariantContext } from './summaryContext';
import { useSummaryGit } from './useSummaryGit';

/** The current chat's workspace and activity in the side panel. */
export function InfoTab() {
    const root = useOptionalRootStore();
    const project = useProjectState();
    const ui = useProjectUi();
    const chat = infoChat(project, ui);
    const hasPlace = hasInfoTarget(project, ui);
    const run = chat?.orchestratorRunId ? project.runs.get(chat.orchestratorRunId) : undefined;
    const stream = useChatStream(chat);
    const secondaryReady = root ? root.secondaryDataReady : true;
    const git = useSummaryGit(chat, hasPlace && secondaryReady);
    const pickerKey = git ? JSON.stringify([git.place.folder.id, git.place.workspace?.id, chat?.id]) : '';
    const panel = useRef<HTMLDivElement>(null);
    const contextMenu = useInfoPanelMenu();
    const pinned = root ? isInfoPinned(root.ui) : false;
    const showContext = chat !== undefined && infoPanelPreferences.isShown('context');

    useLayoutEffect(
        () => () => {
            if (!panel.current?.contains(document.activeElement)) return;
            // A row can replace Info with another tab. Keep keyboard focus in the rail
            // unless another action has already placed it somewhere else.
            requestAnimationFrame(() => {
                if (document.activeElement !== document.body) return;
                document.querySelector<HTMLElement>(`[data-drag-hover-key="${ui.sidePanelTab}"]`)?.focus();
            });
        },
        [ui]
    );

    return (
        <div
            ref={panel}
            className={styles.column}
            role="region"
            aria-label={m.desktop_conversation_info()}
            tabIndex={pinned ? 0 : undefined}
            {...contextMenu.triggerProps}
        >
            {!pinned && (
                <PanelHeader data-info-header="">
                    <span role="heading" aria-level={2}>
                        {m.desktop_conversation_info()}
                    </span>
                    <PanelHeader.Actions>
                        <ClosePanelButton />
                    </PanelHeader.Actions>
                </PanelHeader>
            )}
            {git ? (
                <ComposerBannerVariantContext value="popover">
                    <Scrollable className={styles.scroll} contentClass={styles.content}>
                        <SummaryContent chat={chat} run={run} stream={stream} git={git} pickerKey={pickerKey} />
                    </Scrollable>
                </ComposerBannerVariantContext>
            ) : hasPlace ? (
                <PanelLoadingState label={m.desktop_loading_details()} />
            ) : (
                <PanelEmptyState label={m.desktop_conversation_select_a_chat_to_see_its_info()} fill />
            )}
            <ComposerBannerVariantContext value="popover">
                <div className={styles.footer} data-has-context={showContext || undefined}>
                    <div className={styles.previewDock} data-browser-preview-dock="" />
                    {showContext && <SummaryContext chat={chat} run={run} />}
                </div>
            </ComposerBannerVariantContext>
            {contextMenu.isOpen && <InfoPanelMenu contextMenu={contextMenu} />}
        </div>
    );
}
