import {
    Collapsible,
    CollapsibleMotionContent,
    CollapsibleTrigger,
    useCollapsible,
} from '@clowdy/components/Collapsible';
import { Marker, MarkerContent } from '@clowdy/components/Marker';
import * as m from '@clowdy/i18n/messages';
import { ChevronDown } from '@clowdy/icons/8';
import { cn } from '@clowdy/lib';

import { formatMessageTime } from '../shared/time';
import styles from './NoteLine.module.css';
import toolStyles from './ToolCard.module.css';

export interface NoteLineProps {
    text: string;
    at: number;
    /** What the line leaves out, shown when it is opened. */
    details?: string;
}

function DisclosureHeader({ label, command, at }: { label: string; command?: string; at: number }) {
    const { state } = useCollapsible();

    return (
        <CollapsibleTrigger
            as="button"
            className={styles.command}
            title={m.desktop_recorded_at_time({ time: formatMessageTime(at) })}
        >
            <span className={toolStyles.headerText}>
                <span className={toolStyles.label}>{label}</span>
                {command !== undefined && <code className={toolStyles.chip}>{command}</code>}
            </span>
            <ChevronDown
                className={cn('chevron', 'next', toolStyles.chevron)}
                aria-expanded={state.isExpanded}
                aria-hidden
            />
        </CollapsibleTrigger>
    );
}

/** A note between messages. One with more to say, as the command of a background command, opens to it. */
export function NoteLine({ text, at, details }: NoteLineProps) {
    const command = /^(Background command (?:finished|stopped)): ([\s\S]*)$/.exec(text);

    if (command || details) {
        return (
            <Collapsible className={styles.root}>
                <Marker variant="separator" className={styles.separator}>
                    <DisclosureHeader label={command?.[1] ?? text} command={command?.[2]} at={at} />
                </Marker>
                <CollapsibleMotionContent className={toolStyles.collapse}>
                    <div className={toolStyles.content}>
                        <pre className={toolStyles.pre}>{command ? `$ ${command[2]}` : details}</pre>
                    </div>
                </CollapsibleMotionContent>
            </Collapsible>
        );
    }

    return (
        <Marker
            variant="separator"
            className={styles.separator}
            title={m.desktop_recorded_at_time({ time: formatMessageTime(at) })}
        >
            <MarkerContent className={styles.words}>{text}</MarkerContent>
        </Marker>
    );
}
