import {
    Collapsible,
    CollapsibleMotionContent,
    CollapsibleTrigger,
    useCollapsible,
} from '@clowdy/components/Collapsible';
import { Shimmer } from '@clowdy/components/Shimmer';
import { Text } from '@clowdy/components/Text';
import { ChevronDown } from '@clowdy/icons/8';
import { Brain } from '@clowdy/icons/14';
import { cn } from '@clowdy/lib';

import { Markdown } from './Markdown';
import styles from './ReasoningLine.module.css';
import { headingLabel, splitThought, thoughtLabel } from './reasoning';
import tool from './ToolCard.module.css';

import type { StreamItemBody } from '@clowdy/protocol';

type ReasoningBody = Extract<StreamItemBody, { kind: 'reasoning' }>;

function Header({ body, title, expandable }: { body: ReasoningBody; title?: string; expandable: boolean }) {
    const { state } = useCollapsible();
    const fallback = thoughtLabel(body.done, body.durationMs);
    const label = title ? (body.done ? headingLabel(fallback, title) : title) : fallback;

    const content = (
        <>
            <span className={tool.icon} aria-hidden>
                <Brain />
            </span>
            {body.done ? (
                <Text color="secondary" className={tool.label}>
                    {label}
                </Text>
            ) : (
                <Shimmer as="span" className={tool.label} duration={1}>
                    {label}
                </Shimmer>
            )}
            {expandable && (
                <ChevronDown
                    className={cn('chevron', 'next', tool.chevron)}
                    aria-expanded={state.isExpanded}
                    aria-hidden
                />
            )}
        </>
    );

    return expandable ? (
        <CollapsibleTrigger as="button" className={tool.header}>
            {content}
        </CollapsibleTrigger>
    ) : (
        <div className={cn(tool.header, styles.staticHeader)}>{content}</div>
    );
}

export interface ReasoningLineProps {
    body: ReasoningBody;
}

/**
 * What the agent thought, as a line of the turn in the frame of a tool call: `Thought 3s` (`Thinking…` while it goes on), and a press opens the words,
 * Markdown as the agent wrote it. It is the work behind the answer, so it is closed until the person asks.
 */
export function ReasoningLine({ body }: ReasoningLineProps) {
    const thought = splitThought(body.text);
    const expandable = Boolean(thought.body.trim());

    return (
        <Collapsible className={tool.root} data-state={body.done ? 'done' : 'running'}>
            <Header body={body} title={thought.title} expandable={expandable} />
            {expandable && (
                <CollapsibleMotionContent className={tool.collapse}>
                    <div className={cn(tool.content, styles.text)}>
                        <Markdown text={thought.body} streaming={!body.done} />
                    </div>
                </CollapsibleMotionContent>
            )}
        </Collapsible>
    );
}
