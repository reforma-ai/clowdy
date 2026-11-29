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
import { SKIPPED_ANSWER, splitQuestion } from './questionParts';

import type { StreamItemBody } from '@clowdy/protocol';
import type { MouseEvent, PointerEvent } from 'react';
import type { Selection } from 'react-aria-components';
import type { OwnAnswer } from './ownAnswer';

type QuestionBody = Extract<StreamItemBody, { kind: 'question' }>;

/** The row with the field for the person's own words; an option's id is a slug, so it never meets this one. */
const CUSTOM_ID = '~custom';

export interface QuestionPanelProps {
    question: QuestionBody;
    /** Called with the label of the chosen option, the person's own words, or `Skipped`, and the ids of the files that go with the words. Without it the panel is read-only. */
    onAnswer?: (answer: string, attachmentIds?: string[]) => void | Promise<void>;
    /** The field of the person's own words, when the box under the chat provides a message box for it. Without it the panel has a plain text field. */
    own?: OwnAnswer;
    /** The panel stands in the box under the chat, where it may not take more than half of the window: the question and the options scroll inside it, and Skip and send stay in sight. */
    bounded?: boolean;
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
 * The form of a question the run waits on (default mode), without a frame of its own: the title, the facts, the options as numbered
 * rows with what each one means, the recommended one preselected, a block under them with the field for another answer (a message box when the chat gives one,
 * a plain field otherwise), Skip at the start of the line under them and the send button at its end. The box under the chat draws it in place of the message
 * field; `QuestionCard` frames it in the stream where the box cannot.
 *
 * The field is not a row of the list: the list's own keys (type-ahead, Space, arrows) and its way of giving the focus back to a row would fight with typing.
 */
export function QuestionPanel({ question, onAnswer, own: provided, bounded }: QuestionPanelProps) {
    const { text, options, recommended, questionId } = question;
    const { title, paragraphs } = splitQuestion(text);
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
    const pickUnlessSelecting = (id: string) => {
        if (!window.getSelection()?.toString()) select(id);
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
            <div className={styles.scroll} data-bounded={bounded || undefined}>
                <div className={styles.head}>
                    <Text variant="lg" weight="medium" wrap="anywhere" whitespace="pre-line">
                        {title}
                    </Text>
                    <Show when={paragraphs.length > 0}>
                        <div className={styles.facts}>
                            <For each={paragraphs}>
                                {paragraph => (
                                    <Text key={paragraph} variant="md" color="secondary" whitespace="pre-line">
                                        {paragraph}
                                    </Text>
                                )}
                            </For>
                        </div>
                    </Show>
                </div>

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
                                            onClick={() => pickUnlessSelecting(option.id)}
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
                            {own.render({ onFocus: () => select(CUSTOM_ID), onSubmit: () => void submit() })}
                        </div>
                    </div>
                </div>
            </div>

            <div className={styles.footer}>
                <Button
                    size="sm"
                    variant="filling"
                    isDisabled={!onAnswer || isPending}
                    onPress={() => void deliver(SKIPPED_ANSWER)}
                >
                    Skip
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
