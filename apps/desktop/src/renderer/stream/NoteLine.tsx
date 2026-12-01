import {
    Collapsible,
    CollapsibleMotionContent,
    CollapsibleTrigger,
    useCollapsible,
} from '@clowdy/components/Collapsible';
import { Marker, MarkerContent, MarkerIcon } from '@clowdy/components/Marker';
import { ChevronDown } from '@clowdy/icons/8';
import { Autopilot, BoltFilled, Terminal } from '@clowdy/icons/14';
import { cn } from '@clowdy/lib';

import { formatMessageTime } from '../shared/time';
import styles from './NoteLine.module.css';
import toolStyles from './ToolCard.module.css';

export interface NoteLineProps {
    text: string;
    at: number;
    autopilot?: boolean;
}

function CommandHeader({ label, command, at }: { label: string; command: string; at: number }) {
    const { state } = useCollapsible();

    return (
        <CollapsibleTrigger as="button" className={toolStyles.header} title={`Recorded at ${formatMessageTime(at)}`}>
            <span className={toolStyles.icon} aria-hidden>
                <Terminal />
            </span>
            <span className={toolStyles.headerText}>
                <span className={toolStyles.label}>{label}</span>
                <code className={toolStyles.chip}>{command}</code>
            </span>
            <ChevronDown
                className={cn('chevron', 'next', toolStyles.chevron)}
                aria-expanded={state.isExpanded}
                aria-hidden
            />
        </CollapsibleTrigger>
    );
}

/** Background command notifications use the same compact, expandable line as tool calls. */
export function NoteLine({ text, at, autopilot = false }: NoteLineProps) {
    const command = !autopilot && /^(Background command (?:finished|stopped)): ([\s\S]*)$/.exec(text);

    if (command) {
        return (
            <Collapsible className={toolStyles.root}>
                <CommandHeader label={command[1]} command={command[2]} at={at} />
                <CollapsibleMotionContent className={toolStyles.collapse}>
                    <div className={toolStyles.content}>
                        <pre className={toolStyles.pre}>{`$ ${command[2]}`}</pre>
                    </div>
                </CollapsibleMotionContent>
            </Collapsible>
        );
    }

    return (
        <Marker className={styles.note} title={`Recorded at ${formatMessageTime(at)}`}>
            <MarkerIcon>{autopilot ? <Autopilot /> : <BoltFilled />}</MarkerIcon>
            <MarkerContent>{autopilot ? `Autopilot: ${text}` : text}</MarkerContent>
        </Marker>
    );
}
