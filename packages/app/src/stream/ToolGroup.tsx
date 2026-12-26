import { Brain, Gallery, Tool } from '@clowdy/icons/14';
import { useState } from 'react';

import { isImageView } from './imageViews';
import { ReasoningLine } from './ReasoningLine';
import { ToolCard, type ToolIconComponent, toolCallIcon } from './ToolCard';
import styles from './ToolGroup.module.css';
import { summarizeTools } from './toolGroups';
import { ViewedImages } from './ViewedImages';
import { Worked } from './Worked';
import { WorkingLine } from './WorkingLine';

import type { StreamItem } from '@clowdy/protocol';

const MAX_GROUP_ICONS = 5;

const isView = (item: StreamItem) => item.body.kind === 'tool' && isImageView(item.body);

/** Deduplicated icons of the items inside a group in order of first appearance, capped at five with overflow signalled. */
export function groupIcons(items: readonly StreamItem[]): { icons: ToolIconComponent[]; overflow: boolean } {
    const unique: ToolIconComponent[] = [];
    const seen = new Set<ToolIconComponent>();

    for (const item of items) {
        let Icon: ToolIconComponent | undefined;

        if (item.body.kind === 'reasoning') Icon = Brain;
        else if (item.body.kind === 'tool') Icon = isImageView(item.body) ? Gallery : toolCallIcon(item.body);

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
    /** The calls of the run and the thoughts between them, in order: tool and reasoning items only (`groupToolRuns`). */
    items: StreamItem[];
    /** This group is at the end of the stream while the agent is working. */
    live?: boolean;
    showWorkingPlaceholder?: boolean;
}

/**
 * A run of tool calls, and the thoughts between them, behind one line that says what the calls did (`Ran 18 commands, explored 3 files`), so a turn reads as
 * its phases and not as a list of commands. A closed live group previews the most recent call still running.
 */
export function ToolGroup({ items, live = false, showWorkingPlaceholder = true }: ToolGroupProps) {
    const [open, setOpen] = useState(false);
    const calls = items.flatMap(item => (item.body.kind === 'tool' ? [item.body] : []));
    const running = live && !open ? calls.findLast(call => call.state === 'running') : undefined;
    const { icons, overflow } = groupIcons(items);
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
            <Worked label={summarizeTools(calls)} icon={icon} open={open} onOpenChange={setOpen} ruled>
                {rowsOf(items).map(([item, ...more]) => {
                    if (isView(item)) return <ViewedImages key={item.id} items={[item, ...more]} />;

                    if (item.body.kind === 'tool') return <ToolCard key={item.id} call={item.body} item={item} />;

                    return item.body.kind === 'reasoning' ? <ReasoningLine key={item.id} body={item.body} /> : null;
                })}
            </Worked>
            {live && (running || showWorkingPlaceholder) && <WorkingLine tool={running} />}
        </>
    );
}
