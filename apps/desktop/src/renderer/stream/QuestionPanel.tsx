import { Box } from '@clowdy/components/Box';
import { Button } from '@clowdy/components/Button';
import { For } from '@clowdy/components/For';
import { GridList, GridListItem } from '@clowdy/components/List';
import { Show } from '@clowdy/components/Show';
import { Text } from '@clowdy/components/Text';
import { Textarea } from '@clowdy/components/Textarea';
import { TooltipContent, TooltipTrigger } from '@clowdy/components/Tooltip';
import { Edit } from '@clowdy/icons/12';
import { CircleCheck } from '@clowdy/icons/14';
import { SendBold } from '@clowdy/icons/16';
import { useEffect, useRef, useState } from 'react';
import { Focusable } from 'react-aria-components';

import styles from './QuestionPanel.module.css';
import { dropQuestionDraft, questionDraftOf, saveQuestionDraft } from './questionDrafts';

import type { StreamItemBody } from '@clowdy/protocol';
import type { MouseEvent, PointerEvent } from 'react';
import type { Selection } from 'react-aria-components';
import type { OwnAnswer } from './ownAnswer';

type QuestionBody = Extract<StreamItemBody, { kind: 'question' }>;

/** The row with the field for the person's own words; an option's id is a slug, so it never meets this one. */
const CUSTOM_ID = '~custom';

export interface QuestionPanelProps {
    question: QuestionBody;
    /** Called with the chosen option or the person's own words and files. Without it the panel is read-only. */
    onAnswer?: (answer: string, attachmentIds?: string[]) => void | Promise<void>;
    /** The field of the person's own words, when the box under the chat provides a message box for it. Without it the panel has a plain text field. */
    own?: OwnAnswer;
    onCancel?: () => Promise<void>;
    cancelBlocked?: boolean;
}

/** The label of the option the agent recommends, with a check mark after it whose tip says so. The mark sticks to the last word, so it never wraps onto a line of its own. */
function WithRecommendedMark({ label }: { label: string }) {
    const split = label.lastIndexOf(' ') + 1;

    return (
        <>
            {label.slice(0, split)}
            <span className={styles.tail}>
                {label.slice(split)}
                <TooltipTrigger>
                    {/* The tip is for the pointer: the mark is no stop of its own in the list, and its meaning is in the name. */}
                    <Focusable excludeFromTabOrder>
                        <span className={styles.recommended} role="img" aria-label="Recommended option">
                            <CircleCheck aria-hidden />
                        </span>
                    </Focusable>
                    <TooltipContent>Recommended option</TooltipContent>
                </TooltipTrigger>
            </span>
        </>
    );
}

/**
 * The form under the words of a question the run waits on (default mode): the options as numbered rows with what each one means, the recommended one
 * preselected, a block with the field for another answer (a message box when the chat gives one, a plain field otherwise), Cancel at the start of the line under
 * them and the send button at its end. `QuestionCard` draws it in the stream under the question.
 *
 * The field is not a row of the list: the list's own keys (type-ahead, Space, arrows) and its way of giving the focus back to a row would fight with typing.
 */
export function QuestionPanel({ question, onAnswer, own: provided, onCancel, cancelBlocked }: QuestionPanelProps) {
    const { title, options, recommended, questionId } = question;
    const start = recommended ?? options[0]?.id ?? CUSTOM_ID;
    // A form the person left half done (moved to another chat and back) comes back as it was left.
    const draft = questionDraftOf(questionId);
    const [selected, setSelected] = useState(() =>
        draft && (draft.selected === CUSTOM_ID || options.some(option => option.id === draft.selected))
            ? draft.selected
            : start
    );
    const [custom, setCustom] = useState(() => draft?.custom ?? '');
    const [isPending, setIsPending] = useState(false);
    // Once the answer went through the draft is gone for good, whatever the form does while the question is taken off.
    const answered = useRef(false);
    const fieldRef = useRef<HTMLTextAreaElement>(null);
    const chosen = options.find(option => option.id === selected);

    // The plain field, for a panel whose chat gives no message box: its words are kept in the draft with the pick.
    const plain: OwnAnswer = {
        render: controls => (
            <Textarea
                variant="inline"
                size="md"
                autoResize
                rows={2}
                className={styles.plain}
                textareaClassName={styles.field}
                aria-label="Your own answer"
                placeholder="Or write your own answer"
                ref={fieldRef}
                value={custom}
                onChange={setCustom}
                onFocus={controls.onFocus}
                // Enter sends, Shift+Enter starts a new line.
                onKeyDown={event => {
                    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;

                    event.preventDefault();

                    if (!event.repeat) controls.onSubmit();
                }}
            />
        ),
        empty: custom.trim() === '',
        focus: () => fieldRef.current?.focus({ preventScroll: true }),
        take: () => (custom.trim() === '' ? undefined : { answer: custom.trim() }),
        clear: () => setCustom(''),
    };
    const own = provided ?? plain;
    const canSend = selected === CUSTOM_ID ? !own.empty && !own.blocked : chosen !== undefined;

    const deliver = async (given: string, attachmentIds?: string[], after?: () => void) => {
        if (!onAnswer || isPending) return;

        setIsPending(true);

        try {
            await (attachmentIds ? onAnswer(given, attachmentIds) : onAnswer(given));
            answered.current = true;
            dropQuestionDraft(questionId);
            after?.();
        } finally {
            setIsPending(false);
        }
    };

    const submit = async () => {
        if (selected === CUSTOM_ID) {
            const taken = own.blocked ? undefined : own.take();

            if (taken) await deliver(taken.answer, taken.attachmentIds, own.clear);
        } else if (chosen) {
            await deliver(chosen.label);
        }
    };

    // A form that is back to its start keeps nothing; one the person changed is kept until it is answered.
    useEffect(() => {
        if (answered.current) return;

        if (selected === start && custom === '') dropQuestionDraft(questionId);
        else saveQuestionDraft(questionId, { selected, custom });
    }, [questionId, selected, custom, start]);

    const select = (id: string) => setSelected(id);

    // The words of an option can be selected, to carry a piece of one into the person's own answer. While a row is pressed the library keeps text from being
    // selected, so a press on the words does not reach the row, and a click that left nothing selected picks it instead.
    const keepFromRow = (event: PointerEvent<Element>) => event.stopPropagation();
    const pickUnlessSelecting = (id: string, document: Document) => {
        if (!document.getSelection()?.toString()) select(id);
    };

    // A press anywhere in the block of the own answer picks it and puts the caret in the field, but the controls and the field itself keep their presses.
    const pressOwn = (event: MouseEvent<Element>) => {
        if ((event.target as Element).closest('textarea, [contenteditable], button, a, input, [role="button"]')) return;

        select(CUSTOM_ID);
        own.focus();
    };

    return (
        <form
            className={styles.panel}
            onSubmit={event => {
                event.preventDefault();
                void submit();
            }}
        >
            <div className={styles.choices} role="group" aria-label={title}>
                <Show when={options.length > 0}>
                    <GridList
                        className={styles.options}
                        aria-label={title}
                        size="md"
                        selectionMode="single"
                        disallowEmptySelection
                        selectedKeys={selected === CUSTOM_ID ? [] : [selected]}
                        keyboardNavigationBehavior="tab"
                        onSelectionChange={(keys: Selection) => {
                            const [key] = keys === 'all' ? [] : keys;

                            if (key !== undefined) select(String(key));
                        }}
                    >
                        <For each={options}>
                            {(option, index) => (
                                <GridListItem
                                    key={option.id}
                                    id={option.id}
                                    className={styles.option}
                                    align="start"
                                    scrollActive={false}
                                    textValue={option.label}
                                >
                                    <Text slot="icon" variant="sm" className={styles.number} aria-hidden>
                                        {index + 1}
                                    </Text>
                                    <Box
                                        slot="label"
                                        className={styles.body}
                                        onPointerDown={keepFromRow}
                                        onClick={event =>
                                            pickUnlessSelecting(option.id, event.currentTarget.ownerDocument)
                                        }
                                    >
                                        <span>
                                            {option.id === recommended ? (
                                                <WithRecommendedMark label={option.label} />
                                            ) : (
                                                option.label
                                            )}
                                        </span>
                                        <Show when={option.consequence}>
                                            {consequence => (
                                                <Text variant="md" color="secondary">
                                                    {consequence}
                                                </Text>
                                            )}
                                        </Show>
                                    </Box>
                                </GridListItem>
                            )}
                        </For>
                    </GridList>
                </Show>

                <div
                    className={styles.own}
                    data-own-answer=""
                    data-selected={selected === CUSTOM_ID || undefined}
                    onClick={pressOwn}
                >
                    <Text variant="sm" className={styles.number} aria-hidden>
                        <Edit />
                    </Text>
                    <div className={styles.ownBody}>
                        {own.render({
                            selected: selected === CUSTOM_ID,
                            onFocus: () => select(CUSTOM_ID),
                            onSubmit: () => void submit(),
                        })}
                    </div>
                </div>
            </div>

            <div className={styles.footer}>
                <Button
                    size="sm"
                    variant="filling"
                    isDisabled={!onCancel || isPending || cancelBlocked}
                    tooltip={cancelBlocked ? 'Wait until the files are uploaded' : undefined}
                    onPress={() => {
                        if (!onCancel) return;
                        setIsPending(true);
                        void onCancel().finally(() => setIsPending(false));
                    }}
                >
                    Cancel
                </Button>
                <Button
                    type="submit"
                    color="primary"
                    size="sm"
                    iconOnly
                    rounded
                    isDisabled={!canSend || !onAnswer}
                    isPending={isPending}
                    aria-label="Next"
                    tooltip={own.blocked && selected === CUSTOM_ID ? own.blocked : 'Next'}
                >
                    <SendBold />
                </Button>
            </div>
        </form>
    );
}

/** The options of a cancelled question remain visible without selection controls. */
export function CancelledQuestionOptions({ question }: { question: QuestionBody }) {
    return (
        <div className={styles.panel}>
            <Text variant="sm" color="secondary">
                Question cancelled
            </Text>
            <div className={styles.choices}>
                {question.options.map((option, index) => (
                    <div className={styles.cancelledOption} key={option.id}>
                        <Text variant="sm" className={styles.number} aria-hidden>
                            {index + 1}
                        </Text>
                        <div className={styles.body}>
                            <span>
                                {option.id === question.recommended ? (
                                    <WithRecommendedMark label={option.label} />
                                ) : (
                                    option.label
                                )}
                            </span>
                            {option.consequence && (
                                <Text variant="md" color="secondary">
                                    {option.consequence}
                                </Text>
                            )}
                        </div>
                    </div>
                ))}
            </div>
        </div>
    );
}
