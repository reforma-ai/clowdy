import { useState } from 'react';

import { isImageView } from './imageViews';
import { ReasoningLine } from './ReasoningLine';
import { activityIcon, gitActivityIcon, TOOL_ICONS, ToolCard } from './ToolCard';
import { clowdyGroupOf, gitGroupIcon, summarizeTools, toolGroupIcon } from './toolGroups';
import { ViewedImages } from './ViewedImages';
import { Worked } from './Worked';
import { WorkingLine } from './WorkingLine';

import type { StreamItem } from '@clowdy/protocol';

const isView = (item: StreamItem) => item.body.kind === 'tool' && isImageView(item.body);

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
}

/**
 * A run of tool calls, and the thoughts between them, behind one line that says what the calls did (`Ran 18 commands, explored 3 files`), so a turn reads as
 * its phases and not as a list of commands. A closed live group previews the most recent call still running.
 */
export function ToolGroup({ items, live = false }: ToolGroupProps) {
    const [open, setOpen] = useState(false);
    const calls = items.flatMap(item => (item.body.kind === 'tool' ? [item.body] : []));
    const running = live && !open ? calls.findLast(call => call.state === 'running') : undefined;
    // Clowdy's own commands (`clowdy thread tell`) and Git commands have their own icons, as their rows do, and not the terminal's.
    const clowdyGroup = clowdyGroupOf(calls);
    const gitIcon = clowdyGroup ? undefined : gitGroupIcon(calls);
    const Icon = clowdyGroup
        ? activityIcon(clowdyGroup)
        : gitIcon
          ? gitActivityIcon(gitIcon)
          : TOOL_ICONS[toolGroupIcon(calls)];

    return (
        <>
            <Worked label={summarizeTools(calls)} icon={<Icon aria-hidden />} open={open} onOpenChange={setOpen} ruled>
                {rowsOf(items).map(([item, ...more]) => {
                    if (isView(item)) return <ViewedImages key={item.id} items={[item, ...more]} />;

                    if (item.body.kind === 'tool') return <ToolCard key={item.id} call={item.body} item={item} />;

                    return item.body.kind === 'reasoning' ? <ReasoningLine key={item.id} body={item.body} /> : null;
                })}
            </Worked>
            {live && <WorkingLine tool={running} />}
        </>
    );
}
