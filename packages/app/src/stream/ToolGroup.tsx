import { Brain, Gallery, Robot2, RobotMessage, Tool } from '@clowdy/icons/14';
import { observer } from 'mobx-react-lite';
import { Fragment, useState } from 'react';

import { useOptionalProjectState } from '../stores/hooks';
import { isImageView } from './imageViews';
import { ReasoningLine } from './ReasoningLine';
import { SubagentCard } from './SubagentCard';
import { agentPurpose, childOfCall, isSubagentTool, subagentLabel, subagentName, subagentTitle } from './subagents';
import { NoticeCard } from './ThreadCards';
import { ToolCard, type ToolIconComponent, toolCallIcon } from './ToolCard';
import styles from './ToolGroup.module.css';
import { summarizeGroup } from './toolGroups';
import { firstString } from './toolView';
import { isThreadNotice } from './turns';
import { ViewedImages } from './ViewedImages';
import { Worked } from './Worked';
import { WorkingLine } from './WorkingLine';

import type { StreamItem } from '@clowdy/protocol';

const MAX_GROUP_ICONS = 5;

const isView = (item: StreamItem) => item.body.kind === 'tool' && isImageView(item.body);

const isSubagentItem = (item: StreamItem, childCalls?: ReadonlySet<string>) =>
    item.body.kind === 'tool' &&
    (isSubagentTool(item.body.name) || Boolean(childCalls?.has(`${item.runId}:${item.body.toolCallId}`)));

/** Deduplicated icons of the items inside a group in order of first appearance, capped at five with overflow signalled. */
export function groupIcons(
    items: readonly StreamItem[],
    childCalls?: ReadonlySet<string>
): { icons: ToolIconComponent[]; overflow: boolean } {
    const unique: ToolIconComponent[] = [];
    const seen = new Set<ToolIconComponent>();

    for (const item of items) {
        let Icon: ToolIconComponent | undefined;

        if (item.body.kind === 'reasoning') Icon = Brain;
        else if (isThreadNotice(item)) Icon = RobotMessage;
        else if (item.body.kind === 'tool')
            Icon = isImageView(item.body)
                ? Gallery
                : isSubagentItem(item, childCalls)
                  ? Robot2
                  : toolCallIcon(item.body);

        if (Icon && !seen.has(Icon)) {
            seen.add(Icon);
            unique.push(Icon);
        }
    }

    if (!unique.length) return { icons: [Tool], overflow: false };

    return {
        icons: unique.slice(0, MAX_GROUP_ICONS),
        overflow: unique.length > MAX_GROUP_ICONS,
    };
}

/** The rows of a group: looks at images that follow one another are one line, as the line of looks alone is (`ViewedImages`), and every other item is its own row. */
function rowsOf(items: StreamItem[]): StreamItem[][] {
    const rows: StreamItem[][] = [];

    for (const item of items) {
        const last = rows.at(-1);

        if (isView(item) && last && isView(last[0])) last.push(item);
        else rows.push([item]);
    }

    return rows;
}

export interface ToolGroupProps {
    /** The calls of the run, stopped thread notices, and the thoughts between them, in order (`groupToolRuns`). */
    items: StreamItem[];
    /** This group is at the end of the stream while the agent is working. */
    live?: boolean;
    showWorkingPlaceholder?: boolean;
    /** Whether the stream's run is active, for sub-agent rows inside the group. */
    active?: boolean;
    /** Linked child run calls (`${parentRunId}:${toolCallId}`), for sub-agents whose tool name is not in the static set. */
    childCalls?: ReadonlySet<string>;
    /** Turn marker id when this group opens a turn (a top-level group starting with a thread notice), so `TurnRail` can scroll to it. */
    turn?: string;
}

/**
 * A run of tool calls (including native sub-agents), stopped thread notices, and the thoughts between them, behind one line that says what happened
 * (`Ran 18 commands, explored 3 files, ran 2 subagents`), so a turn reads as its phases and not as a list of cards. A closed live group previews the most recent call still running.
 */
export const ToolGroup = observer(function ToolGroup({
    items,
    live = false,
    showWorkingPlaceholder = true,
    active = false,
    childCalls,
    turn,
}: ToolGroupProps) {
    const [open, setOpen] = useState(false);
    const project = useOptionalProjectState();
    const toolItems = items.filter(item => item.body.kind === 'tool');
    const runningItem =
        live && !open
            ? (toolItems.findLast(
                  item =>
                      item.body.kind === 'tool' && item.body.state === 'running' && !isSubagentItem(item, childCalls)
              ) ?? toolItems.findLast(item => item.body.kind === 'tool' && item.body.state === 'running'))
            : undefined;
    const running = runningItem?.body.kind === 'tool' ? runningItem.body : undefined;
    const runningSubagentText =
        runningItem && running && isSubagentItem(runningItem, childCalls)
            ? (() => {
                  const child = project && childOfCall(project.runs.values(), running.toolCallId, runningItem.runId);
                  return (
                      (child && agentPurpose(child)) ??
                      firstString(running.input, ['description']) ??
                      subagentTitle(subagentLabel(subagentName(running.input)), true)
                  );
              })()
            : undefined;
    const { icons, overflow } = groupIcons(items, childCalls);
    const icon =
        icons.length === 1 ? (
            (() => {
                const SingleIcon = icons[0];
                return <SingleIcon aria-hidden />;
            })()
        ) : (
            <span className={styles.icons} data-overflow={overflow || undefined} aria-hidden>
                {icons.map((Icon, index) => (
                    <Icon key={index} />
                ))}
            </span>
        );

    return (
        <>
            <Worked
                label={summarizeGroup(items, childCalls)}
                icon={icon}
                open={open}
                onOpenChange={setOpen}
                ruled
                turn={turn}
            >
                {rowsOf(items).map(([item, ...more]) => {
                    if (isView(item)) return <ViewedImages key={item.id} items={[item, ...more]} />;

                    if (item.body.kind === 'user' && item.body.from?.kind === 'threadNotice') {
                        return (
                            <Fragment key={item.id}>
                                {item.body.from.threads.map(notice => (
                                    <NoticeCard key={`${item.id}:${notice.chatId}`} notice={notice} />
                                ))}
                            </Fragment>
                        );
                    }

                    if (item.body.kind === 'tool') {
                        if (isSubagentItem(item, childCalls)) {
                            return (
                                <SubagentCard key={item.id} call={item.body} active={active} parentRunId={item.runId} />
                            );
                        }

                        return <ToolCard key={item.id} call={item.body} item={item} />;
                    }

                    return item.body.kind === 'reasoning' ? <ReasoningLine key={item.id} body={item.body} /> : null;
                })}
            </Worked>
            {live && (running || showWorkingPlaceholder) && (
                <WorkingLine tool={runningSubagentText ? undefined : running} text={runningSubagentText} />
            )}
        </>
    );
});
