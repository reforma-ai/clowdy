import { useState } from 'react';

import { ReasoningLine } from './ReasoningLine';
import { activityIcon, TOOL_ICONS, ToolCard } from './ToolCard';
import { clowdyGroupOf, summarizeTools, toolGroupIcon } from './toolGroups';
import { Worked } from './Worked';
import { WorkingLine } from './WorkingLine';

import type { StreamItem } from '@clowdy/protocol';

export interface ToolGroupProps {
    /** The calls of the run and the thoughts between them, in order: tool and reasoning items only (`groupToolRuns`). */
    items: StreamItem[];
    /** This group is at the end of the stream while the agent is working. */
    live?: boolean;
}

/**
 * A run of tool calls, and the thoughts between them, behind one line that says what the calls did (`Ran 18 commands, explored 3 files`; `Ran 1 command` for a
 * single call), so a turn reads as its phases and not as a list of commands. A closed live group previews the most recent call still running. Until a call of a
 * live group has finished there is nothing to say yet (a heading of `Tools` for each first call would be noise), so only the running call shows.
 */
export function ToolGroup({ items, live = false }: ToolGroupProps) {
    const [open, setOpen] = useState(false);
    const calls = items.flatMap(item => (item.body.kind === 'tool' ? [item.body] : []));
    const running = live && !open ? calls.findLast(call => call.state === 'running') : undefined;
    // Clowdy's own commands (`clowdy thread tell`) have the icon of their group, as their rows do, and not the terminal's.
    const clowdyGroup = clowdyGroupOf(calls);
    const Icon = clowdyGroup ? activityIcon(clowdyGroup) : TOOL_ICONS[toolGroupIcon(calls)];

    if (live && calls.every(call => call.state === 'running')) return <WorkingLine tool={calls.at(-1)} />;

    return (
        <>
            <Worked label={summarizeTools(calls)} icon={<Icon aria-hidden />} open={open} onOpenChange={setOpen} ruled>
                {items.map(item => {
                    if (item.body.kind === 'tool') return <ToolCard key={item.id} call={item.body} item={item} />;

                    return item.body.kind === 'reasoning' ? <ReasoningLine key={item.id} body={item.body} /> : null;
                })}
            </Worked>
            {live && <WorkingLine tool={running} />}
        </>
    );
}
