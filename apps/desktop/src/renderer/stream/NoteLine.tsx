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
    autopilot?: boolean;
}

function CommandHeader({ label, command, at }: { label: string; command: string; at: number }) {
    const { state } = useCollapsible();

    return (
        <CollapsibleTrigger
            as="button"
            className={styles.command}
            title={m.desktop_recorded_at_time({ time: formatMessageTime(at) })}
        >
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

/** Background command notifications keep their command available in an expandable divider. */
export function NoteLine({ text, at, autopilot = false }: NoteLineProps) {
    const command = !autopilot && /^(Background command (?:finished|stopped)): ([\s\S]*)$/.exec(text);

    if (command) {
        return (
            <Collapsible className={styles.root}>
                <Marker variant="separator" className={styles.separator}>
                    <CommandHeader label={command[1]} command={command[2]} at={at} />
                </Marker>
                <CollapsibleMotionContent className={toolStyles.collapse}>
                    <div className={toolStyles.content}>
                        <pre className={toolStyles.pre}>{`$ ${command[2]}`}</pre>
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
            <MarkerContent className={styles.words}>{autopilot ? `Autopilot: ${text}` : text}</MarkerContent>
        </Marker>
    );
}
