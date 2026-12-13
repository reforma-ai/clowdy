import { Button } from '@clowdy/components/Button';
import { CopyButton } from '@clowdy/components/CopyButton';
import { Show } from '@clowdy/components/Show';
import * as m from '@clowdy/i18n/messages';
import { EditPen, NewChat, Reply, Split } from '@clowdy/icons/14';

import { formatFullTime, formatMessageTime } from '../shared/time';
import { ForkMenu } from './ForkMenu';
import styles from './MessageActions.module.css';

/** A whole message handed to Reply: who wrote it (the person, or the agent whose answer it is), and its source Markdown. */
export interface ReplyMessage {
    role: 'user' | 'assistant';
    text: string;
    itemId?: string;
    chatId?: string;
}

/** When a row shows: while the pointer or the focus is on its message, or all the time (the last message that has a row). Where the pointer cannot hover, it always shows. */
export type MessageActionsShow = 'hover' | 'always';

/**
 * What the row under a message offers besides the time. Copy is always there; an action that needs a handler is drawn only when it has one, so a
 * page that can do nothing with a message shows no button for it. Later actions are added here as handlers.
 */
export interface MessageActionsConfig {
    show: MessageActionsShow;
    /** Reply: called with the message as it was written, to quote it in the message box. */
    onReply?: (text: string) => void;
    onSideChat?: () => void;
    /** A long swipe to the left over the message, let go, does what the Reply button does (`useSwipeReply`); a message that has no Reply button has no swipe either. */
    swipeToReply?: boolean;
    /** Edit the message in place: drawn only where it is given (`StreamView` gives it to a message of the person's that the agent can rewrite the chat from, and to none while one is being edited). */
    onEdit?: () => void;
    /**
     * Fork into a new chat, at this message: the Fork menu is drawn when this is given (offering Fork and, when `onHandoff` is set, Hand off to a new chat).
     */
    onFork?: () => void;
    /** A fork is being made: `pending` on the button that started it, `blocked` on the others, so there is one at a time. */
    forkState?: 'pending' | 'blocked';
    /** Open an unsent handoff draft through this answer. Drawn as a direct button when `onFork` is absent. */
    onHandoff?: () => void;
}

export interface MessageActionsProps {
    /** The message as it was written, Markdown included: what Copy puts on the clipboard and Reply quotes. */
    text: string;
    /** When the message was written. */
    at: number;
    /** The side of the stream the message is on: the person's on the right, an agent's on the left. */
    align: 'start' | 'end';
    actions: MessageActionsConfig;
}

/**
 * The row under a message: what can be done with it and when it was written. The buttons are in the order they are read and tabbed in, and the time
 * sits on the outside: first on the person's side (`22:54`, Copy, Reply, Edit), last on an agent's (Copy, Reply, Side chat, Fork, `22:54`). It keeps its height whether it shows
 * or not, so showing it never moves the messages around it. Put it as the last child of the element that holds the message: that element is what the
 * pointer or the focus has to be on (see the stylesheet).
 */
export function MessageActions({ text, at, align, actions }: MessageActionsProps) {
    const { show, onReply, onSideChat, onEdit, onFork, forkState, onHandoff } = actions;
    const time = (
        <time className={styles.time} dateTime={new Date(at).toISOString()} title={formatFullTime(at)}>
            {formatMessageTime(at)}
        </time>
    );
    const hasText = text.trim() !== '';

    return (
        <div className={styles.row} data-align={align} data-show={show}>
            {align === 'end' && time}
            {/* A message of files alone has nothing to copy or quote, so no group of those: its empty box would still move the time. Edit stays, since it can be given words. */}
            <Show when={hasText || onEdit}>
                <div className={styles.buttons}>
                    <Show when={hasText}>
                        <CopyButton
                            value={text}
                            variant="filling"
                            size="xs"
                            tooltip={m.desktop_conversation_copy_message()}
                            tooltipPlacement="bottom"
                            aria-label={m.desktop_conversation_copy_message()}
                        />
                    </Show>
                    <Show when={hasText && onReply}>
                        {reply => (
                            <Button
                                variant="filling"
                                size="xs"
                                iconOnly
                                tooltip={m.desktop_conversation_reply()}
                                tooltipPlacement="bottom"
                                aria-label={m.desktop_conversation_reply()}
                                onPress={() => reply(text)}
                            >
                                <Reply />
                            </Button>
                        )}
                    </Show>
                    <Show when={hasText && onSideChat}>
                        {open => (
                            <Button
                                variant="filling"
                                size="xs"
                                iconOnly
                                tooltip={m.desktop_conversation_ask_in_a_side_chat()}
                                tooltipPlacement="bottom"
                                aria-label={m.desktop_conversation_ask_in_a_side_chat()}
                                onPress={open}
                            >
                                <NewChat />
                            </Button>
                        )}
                    </Show>
                    <Show when={onEdit}>
                        {edit => (
                            <Button
                                variant="filling"
                                size="xs"
                                iconOnly
                                tooltip={m.desktop_conversation_edit_message()}
                                tooltipPlacement="bottom"
                                data-edit-message
                                aria-label={m.desktop_conversation_edit_message()}
                                onPress={edit}
                            >
                                <EditPen />
                            </Button>
                        )}
                    </Show>
                    <Show when={onFork}>
                        {fork => <ForkMenu onFork={fork} state={forkState} onHandoff={onHandoff} />}
                    </Show>
                    <Show when={!onFork && onHandoff}>
                        {handoff => (
                            <Button
                                variant="filling"
                                size="xs"
                                iconOnly
                                tooltip={m.desktop_conversation_hand_off_to_a_new_chat()}
                                tooltipPlacement="bottom"
                                aria-label={m.desktop_conversation_hand_off_to_a_new_chat()}
                                onPress={handoff}
                            >
                                <Split />
                            </Button>
                        )}
                    </Show>
                </div>
            </Show>
            {align === 'start' && time}
        </div>
    );
}
