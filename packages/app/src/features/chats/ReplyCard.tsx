import { Button } from '@clowdy/components/Button';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { Close } from '@clowdy/icons/14';

import styles from './ReplyCard.module.css';

import type { ReplyMessage } from '../../stream/MessageActions';

export interface ReplyCardProps {
    /** The message that is replied to: its source Markdown is what the card shows and what is sent. */
    message: ReplyMessage;
    /** Whose message it is, as the person reads it: `You`, or the agent's name. */
    who: string;
    /** The X: reply to nothing. */
    onRemove?: () => void;
    onOpen?: () => void;
    disabled?: boolean;
}

/**
 * The message the box replies to, as a card above the field, where the files of a message are: an accent bar on its start, who wrote it, the words clamped to
 * three lines and an X. It is sent as a quote in front of what is typed; the words themselves stay out of the field, so the draft holds only what the person writes.
 */
export function ReplyCard({ message, who, onRemove, onOpen, disabled }: ReplyCardProps) {
    return (
        <div className={styles.card} role="group" aria-label={m.desktop_replying_to_name({ name: who })}>
            <div className={styles.text}>
                {onOpen ? (
                    <button
                        type="button"
                        className={styles.open}
                        onClick={onOpen}
                        aria-label={m.desktop_conversation_go_to_quoted_message()}
                    >
                        <Text variant="xs" weight="medium">
                            {who}
                        </Text>
                        <p className={styles.quote}>{message.text}</p>
                    </button>
                ) : (
                    <>
                        <Text variant="xs" weight="medium">
                            {who}
                        </Text>
                        <p className={styles.quote}>{message.text}</p>
                    </>
                )}
            </div>
            {onRemove && (
                <Button
                    size="xs"
                    variant="filling"
                    color="secondary"
                    iconOnly
                    aria-label={m.desktop_conversation_remove_quote()}
                    tooltip={m.desktop_conversation_remove_quote()}
                    tooltipPlacement="bottom"
                    isDisabled={disabled}
                    onPress={onRemove}
                >
                    <Close />
                </Button>
            )}
        </div>
    );
}
