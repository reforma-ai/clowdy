import { PanelEmptyState, PanelHeader } from '@clowdy/components/Panel';
import { Scrollable } from '@clowdy/components/Scrollable';
import * as m from '@clowdy/i18n/messages';
import { useLayoutEffect, useRef, useState } from 'react';

import { useChatStream, useProjectState, useProjectUi } from '../../stores';
import { alwaysShowInfo } from '../sidePanel/alwaysShowInfo';
import { ClosePanelButton } from '../sidePanel/ClosePanelButton';
import { infoChat } from '../sidePanel/infoSelection';
import { isRunActive } from './chatRun';
import styles from './InfoTab.module.css';
import { SummaryContext } from './SummaryBlocks';
import { SummaryContent } from './SummaryContent';
import { ComposerBannerVariantContext } from './summaryContext';

/** The current chat's summary in the side panel. */
export function InfoTab() {
    const project = useProjectState();
    const ui = useProjectUi();
    const chat = alwaysShowInfo.enabled
        ? infoChat(project, ui)
        : !ui.draft && ui.chatId
          ? project.chats.get(ui.chatId)
          : undefined;
    const run = chat?.orchestratorRunId ? project.runs.get(chat.orchestratorRunId) : undefined;
    const stream = useChatStream(chat);
    const panel = useRef<HTMLDivElement>(null);
    const [lastReading, setLastReading] = useState<{ runId: string; finishedAt?: number }>();
    const hasContext = !!run?.context && run.context.size > 0;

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
                <PanelHeader>
                    <span>{m.desktop_conversation_chat_summary()}</span>
                    <PanelHeader.Actions>
                        <ClosePanelButton />
                    </PanelHeader.Actions>
                </PanelHeader>
            )}
            {chat ? (
                <ComposerBannerVariantContext value="popover">
                    <Scrollable className={styles.scroll} contentClass={styles.content}>
                        <SummaryContent chat={chat} run={run} stream={stream} />
                    </Scrollable>
                </ComposerBannerVariantContext>
            ) : (
                <PanelEmptyState label={m.desktop_conversation_select_a_chat_to_see_its_info()} fill />
            )}
            <ComposerBannerVariantContext value="popover">
                <div className={styles.footer} data-has-context={hasContext || awaitingContext || undefined}>
                    <div className={styles.previewDock} data-browser-preview-dock="" />
                    {chat && (hasContext || awaitingContext) && (
                        <SummaryContext chat={chat} run={run} awaitingReading={awaitingContext} />
                    )}
                </div>
            </ComposerBannerVariantContext>
        </div>
    );
}
