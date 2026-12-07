import { Text } from '@clowdy/components/Text';

import { Unavailable } from '../../shared/Unavailable';
import { ComposerSend, type ComposerSendProps } from './ComposerSend';
import styles from './ComposerSend.module.css';
import { useHasWords } from './composerDocBox';

import type { ComposerDoc } from '@clowdy/components/RichInput';
import type { DocBox } from './composerDocBox';

export interface ComposerSendSlotProps extends Omit<ComposerSendProps, 'canSend' | 'blocked'> {
    /** Where the words are held (see `ComposerField`), and the key and page words they are read under. */
    docBox: DocBox;
    docKey: string;
    pageDoc?: ComposerDoc;
    /** There is something to send besides words: a file, a message that is on its way, a first message that has not gone through. */
    hasOther: boolean;
    /** Why the message cannot go yet; it is said by the tooltip once there is a message. */
    blockedHint: string | undefined;
    /** The message is held back by something else than the hint: the draft is being sent. */
    inFlight: boolean;
}

/**
 * Send, with the reason it is off. It is the only part of the card that follows the words: it draws itself again when words appear or all of
 * them go, not for each letter.
 */
export function ComposerSendSlot({
    docBox,
    docKey,
    pageDoc,
    hasOther,
    blockedHint,
    inFlight,
    label,
    ...send
}: ComposerSendSlotProps) {
    const hasMessage = useHasWords(docBox, docKey, pageDoc) || hasOther;

    return (
        <Unavailable label={label ?? 'Send'} hint={hasMessage ? blockedHint : undefined}>
            <ComposerSend
                {...send}
                label={label}
                canSend={hasMessage}
                blocked={blockedHint !== undefined || inFlight}
            />
        </Unavailable>
    );
}

export interface ComposerSendStatusProps {
    docBox: DocBox;
    docKey: string;
    pageDoc?: ComposerDoc;
    /** There is something to send besides words (see `ComposerSendSlotProps`). */
    hasOther: boolean;
    /** Why Send is off: said here as well as in its tooltip, once there is a message, so the reason is in view without a pointer. */
    blockedHint: string | undefined;
    /** What happened to a message that has not gone through yet, said whatever the box holds now: a send that is waiting for its retry. */
    note?: string;
}

/**
 * The line in the card that says why a message is not going: Send is off for a reason (a file still uploading or failed, the folder not read
 * yet, no provider), or an earlier message waits to be sent again. Like `ComposerSendSlot` it follows only whether there are words.
 */
export function ComposerSendStatus({ docBox, docKey, pageDoc, hasOther, blockedHint, note }: ComposerSendStatusProps) {
    const hasMessage = useHasWords(docBox, docKey, pageDoc) || hasOther;
    const text = (hasMessage && blockedHint) || note;

    return (
        <div className={styles.status} role="status" aria-live="polite" hidden={!text}>
            {text && (
                <Text variant="xs" color="secondary">
                    {text}
                </Text>
            )}
        </div>
    );
}
