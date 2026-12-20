import * as m from '@clowdy/i18n/messages';

import { Unavailable } from '../../shared/Unavailable';
import { ComposerSend, type ComposerSendProps } from './ComposerSend';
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
        <Unavailable
            label={label ?? m.desktop_conversation_send()}
            hint={hasMessage && !send.isPending ? blockedHint : undefined}
        >
            <ComposerSend
                {...send}
                label={label}
                canSend={hasMessage}
                blocked={blockedHint !== undefined || inFlight}
            />
        </Unavailable>
    );
}
