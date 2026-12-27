import { PanelEmptyState, PanelHeader, PanelLoadingState } from '@clowdy/components/Panel';
import { Scrollable } from '@clowdy/components/Scrollable';
import * as m from '@clowdy/i18n/messages';
import { useLayoutEffect, useRef, useState } from 'react';

import { useChatStream, useOptionalRootStore, useProjectState, useProjectUi } from '../../stores';
import { alwaysShowInfo } from '../sidePanel/alwaysShowInfo';
import { ClosePanelButton } from '../sidePanel/ClosePanelButton';
import { hasInfoTarget, infoChat } from '../sidePanel/infoSelection';
import { isRunActive } from './chatRun';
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
    const secondaryReady = typeof root?.secondaryDataReady === 'boolean' ? root.secondaryDataReady : true;
    const git = useSummaryGit(chat, hasPlace && secondaryReady);
    const pickerKey = git ? JSON.stringify([git.place.folder.id, git.place.workspace?.id, chat?.id]) : '';
    const panel = useRef<HTMLDivElement>(null);
    const [lastReading, setLastReading] = useState<{ runId: string; finishedAt?: number }>();
    const hasContext = !!run?.context && run.context.size > 0;
    const hasRunTiming = chat?.runTiming !== undefined;
    const showContext = infoPanelPreferences.isShown('context');

    if (run && hasContext && (lastReading?.runId !== run.id || lastReading.finishedAt !== run.finishedAt)) {
        setLastReading({ runId: run.id, finishedAt: run.finishedAt });
    }

    // Resending an edit invalidates the reading just before the run is queued again.
    const awaitingContext =
        !hasContext &&
        run !== undefined &&
        lastReading?.runId === run.id &&
        ((run.finishedAt !== undefined && run.finishedAt === lastReading.finishedAt) || isRunActive(run));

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
        <div ref={panel} className={styles.column}>
            {!alwaysShowInfo.enabled && (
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
                {(() => {
                    const showFooterContext =
                        showContext && Boolean(chat && (hasContext || awaitingContext || hasRunTiming));
                    return (
                        <div className={styles.footer} data-has-context={showFooterContext || undefined}>
                            <div className={styles.previewDock} data-browser-preview-dock="" />
                            {showFooterContext && chat && (
                                <SummaryContext chat={chat} run={run} awaitingReading={awaitingContext} />
                            )}
                        </div>
                    );
                })()}
            </ComposerBannerVariantContext>
        </div>
    );
}
