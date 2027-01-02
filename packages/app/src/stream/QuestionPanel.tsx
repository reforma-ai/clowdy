import { Attachments, PreviewableAttachment } from '@clowdy/components/Attachment';
import { Box } from '@clowdy/components/Box';
import { Button } from '@clowdy/components/Button';
import { Chip } from '@clowdy/components/Chip';
import { For } from '@clowdy/components/For';
import { GridList, GridListItem } from '@clowdy/components/List';
import { Show } from '@clowdy/components/Show';
import { Text } from '@clowdy/components/Text';
import { Textarea } from '@clowdy/components/Textarea';
import { TooltipContent, TooltipTrigger } from '@clowdy/components/Tooltip';
import * as m from '@clowdy/i18n/messages';
import { ChevronDown } from '@clowdy/icons/8';
import { Edit } from '@clowdy/icons/12';
import {
    CircleCheck,
    Message,
    Plus,
    ChevronDown as StepChevronDown,
    ChevronUp as StepChevronUp,
} from '@clowdy/icons/14';
import { SendBold } from '@clowdy/icons/16';
import { cn } from '@clowdy/lib';
import {
    type CSSProperties,
    use,
    useCallback,
    useEffect,
    useLayoutEffect,
    useMemo,
    useRef,
    useState,
    useSyncExternalStore,
} from 'react';
import { Focusable } from 'react-aria-components';
import { flushSync } from 'react-dom';

import { autoAnswerCountdown } from '../shared/AutoAnswerDot';
import { ComposerButtonRing } from '../shared/ComposerButtonRing';
import { isPicture } from '../shared/pictures';
import { AskOptionMarker } from './AskOptionMarker';
import { AuthorLine } from './AuthorLine';
import { Markdown } from './Markdown';
import { WidgetStreamingContext } from './markdown/widgetContext';
import { OptionPreview, OptionPreviewDialog, type PreviewedOption } from './OptionPreviews';
import { OwnAnswerContext } from './ownAnswerContext';
import { personMarkdown } from './personMarkdown';
import { hasPointerMoved, isActivityKey, type PointerPoint } from './pointerActivity';
import styles from './QuestionPanel.module.css';
import {
    draftByPlace,
    draftForQuestions,
    dropQuestionDraft,
    isQuestionPending,
    questionDraftOf,
    saveQuestionDraft,
    setQuestionPending,
    subscribeQuestionPending,
} from './questionDrafts';
import {
    askAnswerSelection,
    askFieldPlaceholder,
    askQuestionCopy,
    CUSTOM_ID,
    type NormalizedQuestion,
    normalizeQuestions,
    preferredSelection,
    type QuestionBody,
    questionBadgeLabel,
    type ResolvedQuestionAnswer,
    resolveQuestionAnswer,
} from './questionModel';
import { StreamLinksContext } from './StreamLinks';
import { useAttachmentPreviews } from './useAttachmentPreviews';

import type {
    Attachment,
    QuestionEntryAnswer,
    QuestionEntryAnswerInput,
    QuestionNote,
    QuestionNoteInput,
} from '@clowdy/protocol';
import type { KeyboardEvent, MouseEvent, PointerEvent } from 'react';
import type { Selection } from 'react-aria-components';
import type { OwnAnswer } from './ownAnswer';

export interface QuestionPanelProps {
    question: QuestionBody;
    /** Stream item id for prose selection / anchor tracking. */
    itemId?: string;
    /** Called with the chosen option or the person's own words and files (single question). Without it or `onAnswerQuestions` the panel is read-only. */
    onAnswer?: (
        answer: string,
        attachmentIds?: string[],
        note?: QuestionNoteInput
    ) => boolean | void | Promise<boolean | void>;
    /** Called with per-question answers keyed by sub-question id (multi-question, or single-question with a per-question note). */
    onAnswerQuestions?: (
        answers: Record<string, QuestionEntryAnswerInput>,
        note?: QuestionNoteInput
    ) => boolean | void | Promise<boolean | void>;
    /** The field of the person's own words, when the box under the chat provides a message box for it. Without it the panel has a plain text field. */
    own?: OwnAnswer;
    onCancel?: () => Promise<void>;
    cancelBlocked?: boolean;
    onCancelTimeout?: () => void | boolean | Promise<void | boolean>;
}

/** Heading, description and optional note for one question block, in the same prose style as the agent's messages. */
export function QuestionProse({
    title,
    description,
    note,
    itemId,
    answered = false,
    active = false,
    label,
}: {
    title: string;
    description?: string;
    note?: string;
    itemId?: string;
    answered?: boolean;
    active?: boolean;
    label?: string;
}) {
    const heading = `${answered ? '######' : '####'} ${title.replace(/^#+\s*/, '')}`;
    const body = description ? `${heading}\n\n${description}` : heading;

    return (
        <div className={styles.prose} data-message="" data-message-id={itemId} data-scroll-anchor={itemId}>
            {label !== undefined && (
                <Chip size="xs" className={styles.proseNumber} data-active={active || undefined}>
                    {label}
                </Chip>
            )}
            <WidgetStreamingContext value={false}>
                <Markdown text={body} />
            </WidgetStreamingContext>
            <Show when={note}>
                {text => (
                    <Text variant="sm" color="secondary">
                        {text}
                    </Text>
                )}
            </Show>
        </div>
    );
}

function stripRecommendedSuffix(label: string): string {
    const stripped = label.replace(/\s+\(recommended\)\s*$/i, '').trimEnd();
    return stripped || label;
}

/** The label of the option the agent recommends, with a check mark after it whose tip says so. The mark sticks to the last word, so it never wraps onto a line of its own. */
function WithRecommendedMark({ label }: { label: string }) {
    const text = stripRecommendedSuffix(label);
    const split = text.lastIndexOf(' ') + 1;

    return (
        <>
            {text.slice(0, split)}
            <span className={styles.tail}>
                {text.slice(split)}
                <TooltipTrigger>
                    {/* The tip is for the pointer: the mark is no stop of its own in the list, and its meaning is in the name. */}
                    <Focusable excludeFromTabOrder>
                        <span
                            className={styles.recommended}
                            role="img"
                            aria-label={m.desktop_conversation_recommended_option()}
                        >
                            <CircleCheck aria-hidden />
                        </span>
                    </Focusable>
                    <TooltipContent>{m.desktop_conversation_recommended_option()}</TooltipContent>
                </TooltipTrigger>
            </span>
        </>
    );
}

function AnsweredFiles({ attachments }: { attachments: readonly Attachment[] }) {
    const { attachmentBlob } = use(StreamLinksContext);
    const previews = useAttachmentPreviews(attachments);
    const gallery = attachments.flatMap(attachment => {
        const src = previews.get(attachment.id);
        return src && isPicture(attachment.mediaType) ? [{ src, alt: attachment.name }] : [];
    });

    if (attachments.length === 0) return null;

    return (
        <Attachments size="sm" className={styles.answeredFiles}>
            {attachments.map(attachment => (
                <PreviewableAttachment
                    key={attachment.id}
                    gallery={gallery}
                    data={{
                        id: attachment.id,
                        filename: attachment.name,
                        mediaType: attachment.mediaType,
                        size: attachment.size,
                        preview: previews.get(attachment.id) ?? undefined,
                    }}
                    loading={Boolean(attachmentBlob && isPicture(attachment.mediaType) && !previews.has(attachment.id))}
                />
            ))}
        </Attachments>
    );
}

/** Cards stand up to three in a row, four as two by two; a narrow place takes fewer (`.optionCards`). */
function cardColumns(count: number): CSSProperties {
    return { '--option-columns': count === 4 ? 2 : Math.min(count, 3) } as CSSProperties;
}

function QuestionOptionsCard({
    question,
    title,
    selectedIds,
    onSelectionChange,
    own,
    questionNote,
    onInteract,
    answered = false,
    answeredText = '',
    answeredAttachments = [],
    answeredNote,
}: {
    question: NormalizedQuestion;
    title: string;
    selectedIds: readonly string[];
    onSelectionChange: (ids: string[]) => void;
    own?: OwnAnswer;
    questionNote?: OwnAnswer;
    onInteract?: () => void;
    answered?: boolean;
    answeredText?: string;
    answeredAttachments?: readonly Attachment[];
    answeredNote?: QuestionNote;
}) {
    const { taskOfKey, skillOfName, chatOfId } = use(StreamLinksContext);
    const multiSelect = question.multiSelect;
    const customSelected = selectedIds.includes(CUSTOM_ID);
    const selectedKeys = useMemo(() => new Set(selectedIds.filter(id => id !== CUSTOM_ID)), [selectedIds]);
    const hasPresetSelection = selectedKeys.size > 0;
    const pickedOptionIndex = !multiSelect ? question.options.findIndex(option => selectedKeys.has(option.id)) : -1;
    const noteHeading =
        pickedOptionIndex >= 0
            ? m.desktop_question_note_on_option({ number: pickedOptionIndex + 1 })
            : m.desktop_question_note_label();
    const showActiveNoteTray = !answered && questionNote !== undefined && (hasPresetSelection || !questionNote.empty);
    const showAnsweredNoteTray =
        answered &&
        answeredNote !== undefined &&
        (answeredNote.text.trim() !== '' || (answeredNote.attachments?.length ?? 0) > 0);
    const placeholder = askFieldPlaceholder(question);
    const [showUnpicked, setShowUnpicked] = useState(false);

    const visibleOptions = useMemo(
        () =>
            question.options.flatMap((option, index) =>
                !answered || showUnpicked || selectedKeys.has(option.id) ? [{ option, number: index + 1 }] : []
            ),
        [question.options, answered, showUnpicked, selectedKeys]
    );
    const hasUnpickedOptions = answered && question.options.some(option => !selectedKeys.has(option.id));
    const showOwn = !answered || customSelected;

    const previewed = useMemo(
        () => question.options.filter((option): option is PreviewedOption => !!option.preview),
        [question.options]
    );
    // An answered question is read again for its answer: the previews come back with the options that were not picked.
    const asCards = previewed.length > 0 && (!answered || showUnpicked);
    const [openPreviewId, setOpenPreviewId] = useState<string>();

    // The words of an option can be selected, to carry a piece of one into the person's own answer. While a row is pressed the library keeps text from being
    // selected, so a press on the words does not reach the row, and a click that left nothing selected picks it instead.
    const keepFromRow = (event: PointerEvent<Element>) => event.stopPropagation();

    const pickOption = useCallback(
        (id: string) => {
            if (answered) return;
            if (!multiSelect) {
                onSelectionChange([id]);
                return;
            }
            const next = new Set(selectedIds);
            if (!next.delete(id)) next.add(id);
            onSelectionChange([...next]);
        },
        [answered, multiSelect, selectedIds, onSelectionChange]
    );

    const pickUnlessSelecting = (id: string, doc: Document) => {
        if (!doc.getSelection()?.toString()) pickOption(id);
    };

    const handleGridSelectionChange = (keys: Selection) => {
        if (answered) return;
        if (keys === 'all') {
            const all = question.options.map(o => o.id);
            onSelectionChange(multiSelect && customSelected ? [...all, CUSTOM_ID] : all);
            return;
        }
        const ids = [...keys].map(String);
        if (!multiSelect) {
            if (ids.length === 0 && !customSelected) return;
            onSelectionChange(ids.slice(-1));
            return;
        }
        onSelectionChange(customSelected ? [...ids, CUSTOM_ID] : ids);
    };

    const selectCustom = () => {
        if (answered) return;
        if (!multiSelect) {
            if (selectedIds[0] !== CUSTOM_ID) onSelectionChange([CUSTOM_ID]);
            return;
        }
        if (!customSelected) onSelectionChange([...selectedIds, CUSTOM_ID]);
    };

    const pressOwn = (event: MouseEvent<Element>) => {
        if (answered) return;
        const target = event.target as Element;
        if (target.closest('textarea, [contenteditable], button, a, input, [role="button"]')) return;
        if (multiSelect && customSelected && target.closest('[data-own-toggle]')) {
            onSelectionChange(selectedIds.filter(id => id !== CUSTOM_ID));
            return;
        }
        selectCustom();
        own?.focus();
    };

    const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
        if (answered || event.altKey || event.ctrlKey || event.metaKey || event.nativeEvent.isComposing) return;
        if (event.key.length !== 1 || event.key === ' ') return;

        event.stopPropagation();
        const target = event.target as HTMLElement;
        if (target.closest('input, textarea, [contenteditable="true"], button, [role="button"]')) return;

        const option = /^[1-9]$/.test(event.key) ? question.options[Number(event.key) - 1] : undefined;
        if (option) {
            event.preventDefault();
            pickOption(option.id);
        }
    };

    const card = (
        <Show when={visibleOptions.length > 0 || showOwn || showAnsweredNoteTray}>
            <div
                className={styles.card}
                role="group"
                aria-label={title}
                tabIndex={answered ? undefined : -1}
                onKeyDownCapture={handleKeyDown}
            >
                <div className={styles.cardChoices}>
                    <Show when={visibleOptions.length > 0}>
                        <GridList
                            className={cn(styles.optionList, asCards && styles.optionCards)}
                            style={asCards ? cardColumns(question.options.length) : undefined}
                            aria-label={title}
                            size="md"
                            layout={asCards ? 'grid' : 'stack'}
                            interactive={!answered}
                            selectionMode={multiSelect ? 'multiple' : 'single'}
                            disallowEmptySelection={!multiSelect && !customSelected}
                            selectedKeys={selectedKeys}
                            escapeKeyBehavior="none"
                            keyboardNavigationBehavior="tab"
                            onSelectionChange={handleGridSelectionChange}
                        >
                            <For each={visibleOptions}>
                                {({ option, number }) => (
                                    <GridListItem
                                        key={option.id}
                                        id={option.id}
                                        className={styles.optionItem}
                                        align="start"
                                        scrollActive={false}
                                        textValue={option.label}
                                        data-answered={answered ? '' : undefined}
                                        data-option-id={option.id}
                                    >
                                        {asCards && option.preview && (
                                            <Box slot="startAffix" className={styles.optionPreview}>
                                                <OptionPreview
                                                    option={option as PreviewedOption}
                                                    onOpen={() => {
                                                        onInteract?.();
                                                        setOpenPreviewId(option.id);
                                                    }}
                                                />
                                            </Box>
                                        )}
                                        <Text slot="icon" variant="sm" className={styles.optionIcon} aria-hidden>
                                            <AskOptionMarker number={number} multiSelect={multiSelect} />
                                        </Text>
                                        <Box
                                            slot="label"
                                            className={styles.optionLabel}
                                            onPointerDown={keepFromRow}
                                            onClick={
                                                answered
                                                    ? undefined
                                                    : event =>
                                                          pickUnlessSelecting(
                                                              option.id,
                                                              event.currentTarget.ownerDocument
                                                          )
                                            }
                                        >
                                            <span>
                                                {option.recommended ? (
                                                    <WithRecommendedMark label={option.label} />
                                                ) : (
                                                    option.label
                                                )}
                                            </span>
                                            <Show when={option.description}>
                                                {description => (
                                                    <Text
                                                        variant="sm"
                                                        color="secondary"
                                                        className={styles.optionDescription}
                                                    >
                                                        {description}
                                                    </Text>
                                                )}
                                            </Show>
                                        </Box>
                                    </GridListItem>
                                )}
                            </For>
                        </GridList>
                    </Show>

                    <Show when={showOwn}>
                        <div
                            className={styles.own}
                            data-own-answer=""
                            data-field=""
                            data-answered={answered ? '' : undefined}
                            data-selected={customSelected ? 'true' : undefined}
                            onClick={pressOwn}
                        >
                            <Text variant="sm" className={styles.optionIcon} data-own-toggle="" aria-hidden>
                                <Edit />
                            </Text>
                            <div className={styles.ownBody}>
                                {answered ? (
                                    <div className={styles.ownLabel}>
                                        {customSelected ? (
                                            <>
                                                {answeredText.trim() !== '' && (
                                                    <Markdown
                                                        text={personMarkdown(answeredText, {
                                                            taskOfKey,
                                                            skillOfName,
                                                            chatOfId,
                                                        })}
                                                        fromPerson
                                                    />
                                                )}
                                                <AnsweredFiles attachments={answeredAttachments} />
                                                {answeredText.trim() === '' && answeredAttachments.length === 0 && (
                                                    <span className={styles.fieldLabel}>
                                                        {m.desktop_conversation_other()}
                                                    </span>
                                                )}
                                            </>
                                        ) : (
                                            <span className={styles.fieldLabel}>{m.desktop_conversation_other()}</span>
                                        )}
                                    </div>
                                ) : (
                                    own?.render({
                                        selected: customSelected,
                                        placeholder,
                                        onFocus: () => {
                                            onInteract?.();
                                            selectCustom();
                                        },
                                        onSubmit: () => {
                                            const form = document.activeElement?.closest('form');
                                            form?.requestSubmit();
                                        },
                                    })
                                )}
                            </div>
                        </div>
                    </Show>
                </div>

                {showActiveNoteTray && (
                    <div
                        className={styles.noteTray}
                        data-question-note-tray=""
                        onClick={event => {
                            const target = event.target as Element;
                            if (target.closest('textarea, [contenteditable], button, a, input, [role="button"]'))
                                return;
                            questionNote.focus();
                        }}
                    >
                        <div className={styles.noteTrayInput}>
                            <Message className={styles.noteTrayIcon} aria-hidden />
                            <div className={styles.noteTrayField}>
                                {questionNote.render({
                                    selected: true,
                                    variant: 'subnote',
                                    label: noteHeading,
                                    placeholder: m.desktop_question_add_note_to_choice(),
                                    onFocus: () => onInteract?.(),
                                    onSubmit: () => {
                                        const form = document.activeElement?.closest('form');
                                        form?.requestSubmit();
                                    },
                                })}
                            </div>
                        </div>
                    </div>
                )}

                {showAnsweredNoteTray && answeredNote && (
                    <div className={styles.noteTray} data-answered="" data-slot="question-subnote">
                        <div className={styles.noteTrayBody}>
                            <Text variant="sm" color="secondary" className={styles.noteTrayTitle}>
                                <Message aria-hidden />
                                {noteHeading}
                            </Text>
                            {answeredNote.text.trim() !== '' && (
                                <div className={styles.noteTrayAnsweredText} data-slot="question-subnote-text">
                                    <Markdown
                                        text={personMarkdown(answeredNote.text, { taskOfKey, skillOfName, chatOfId })}
                                        fromPerson
                                    />
                                </div>
                            )}
                            <AnsweredFiles attachments={answeredNote.attachments ?? []} />
                        </div>
                    </div>
                )}
            </div>
        </Show>
    );

    const previews = previewed.length > 0 && (
        <OptionPreviewDialog
            options={previewed}
            openId={openPreviewId}
            onOpenChange={setOpenPreviewId}
            onChoose={
                answered
                    ? undefined
                    : id => {
                          onInteract?.();
                          if (!selectedKeys.has(id)) pickOption(id);
                      }
            }
        />
    );

    if (!hasUnpickedOptions)
        return (
            <>
                {card}
                {previews}
            </>
        );

    return (
        <div className={styles.answeredStack}>
            {card}
            {previews}
            <Button
                type="button"
                variant="inline"
                color="secondary"
                size="sm"
                className={styles.unpickedToggle}
                aria-expanded={showUnpicked}
                onPress={() => setShowUnpicked(value => !value)}
            >
                {showUnpicked
                    ? m.desktop_conversation_hide_not_accepted_options()
                    : m.desktop_conversation_show_not_accepted_options()}
                <ChevronDown className="chevron" aria-expanded={showUnpicked} aria-hidden />
            </Button>
        </div>
    );
}

/**
 * The form for one or more questions the run waits on (default mode): each question has its heading, Markdown description and bordered options card
 * (with numbered single-select rows or checkboxes for multi-select, plus an inline Other row with rich text & attachments), and a sticky bordered
 * footer with question navigation and the countdown or progress on the left, and Cancel + Send on the right.
 */
export function QuestionPanel({
    question,
    itemId,
    onAnswer,
    onAnswerQuestions,
    own: provided,
    onCancel,
    cancelBlocked,
    onCancelTimeout,
}: QuestionPanelProps) {
    const given = use(OwnAnswerContext);
    const contextOwn = given?.questionId === question.questionId ? given : undefined;
    const questions = useMemo(() => normalizeQuestions(question), [question]);
    const [draft] = useState(() => {
        const saved = questionDraftOf(question.questionId);
        return saved && draftForQuestions(saved, questions);
    });
    const [selectedByQuestion, setSelectedByQuestion] = useState<Record<string, string[] | undefined>>(
        () => draft?.selectedByQuestion ?? {}
    );
    const [customByQuestion, setCustomByQuestion] = useState<Record<string, string>>(
        () => draft?.customByQuestion ?? {}
    );
    const [noteByQuestion, setNoteByQuestion] = useState<Record<string, string>>(() => draft?.noteByQuestion ?? {});
    const [sendRefused, setSendRefused] = useState(false);
    const isPending = useSyncExternalStore(subscribeQuestionPending, () => isQuestionPending(question.questionId));
    const [noteOpen, setNoteOpen] = useState(false);
    const noteField = useRef<HTMLDivElement>(null);
    const [activeIndex, setActiveIndex] = useState(0);
    const [highlightedIndex, setHighlightedIndex] = useState<number | null>(null);
    const [timeoutCancelled, setTimeoutCancelled] = useState(false);
    const timeoutCancelledRef = useRef(false);
    const pointerAnchorRef = useRef<PointerPoint | null>(null);
    const prevHasDraftRef = useRef(false);
    const [now, setNow] = useState(() => Date.now());
    const answered = useRef(false);
    const flowRef = useRef<HTMLDivElement>(null);
    const questionRefs = useRef<(HTMLDivElement | null)[]>([]);
    const programmaticUntil = useRef(0);
    const highlightTimer = useRef<number | null>(null);
    const pendingFocusCleanup = useRef<(() => void) | null>(null);
    const fieldRefs = useRef<Record<string, HTMLTextAreaElement | null>>({});
    const subNoteFieldRefs = useRef<Record<string, HTMLTextAreaElement | null>>({});

    const selection = useMemo(() => preferredSelection(questions, selectedByQuestion), [questions, selectedByQuestion]);
    const baseline = useMemo(() => preferredSelection(questions, {}), [questions]);
    const canSubmit = questions.length > 1 ? Boolean(onAnswerQuestions) : Boolean(onAnswer || onAnswerQuestions);
    const acceptsSubNotes = canSubmit && Boolean(question.acceptsQuestionNotes);
    // Global round note stays on multi-question cards only; single-question cards use the per-question footer tray.
    const note = questions.length > 1 && canSubmit && question.acceptsNote ? contextOwn?.note : undefined;
    const showNote = note !== undefined && (noteOpen || !note.empty);
    const focusNote = showNote && noteOpen;
    const activeAutoAnswerAt = !timeoutCancelled && !contextOwn?.timeoutCancelled ? question.autoAnswerAt : undefined;

    useEffect(() => {
        timeoutCancelledRef.current = false;
        pointerAnchorRef.current = null;
        prevHasDraftRef.current = false;
        setTimeoutCancelled(false);
    }, [question.questionId]);

    useEffect(() => {
        pointerAnchorRef.current = null;
        if (question.autoAnswerAt === undefined) {
            timeoutCancelledRef.current = false;
        }
    }, [question.autoAnswerAt]);

    useEffect(() => {
        if (activeAutoAnswerAt === undefined) return;
        setNow(Date.now());
        const timer = window.setInterval(() => setNow(Date.now()), 1000);
        return () => clearInterval(timer);
    }, [activeAutoAnswerAt]);

    const cancelTimeout = useCallback(() => {
        if (activeAutoAnswerAt === undefined || timeoutCancelledRef.current) return;
        timeoutCancelledRef.current = true;
        setTimeoutCancelled(true);
        const result = (onCancelTimeout ?? contextOwn?.cancelTimeout)?.();
        if (result && typeof (result as Promise<unknown>).then === 'function') {
            void Promise.resolve(result).then(ok => {
                if (ok === false) {
                    timeoutCancelledRef.current = false;
                    setTimeoutCancelled(false);
                }
            });
        } else if (result === false) {
            timeoutCancelledRef.current = false;
            setTimeoutCancelled(false);
        }
    }, [activeAutoAnswerAt, onCancelTimeout, contextOwn?.cancelTimeout]);

    useLayoutEffect(() => {
        if (!focusNote) return;
        const scroller = findScrollContainer(flowRef.current);
        if (!scroller) return;
        // All the way down on initial open, so the note keeps the form's gap above the sticky footer instead of touching its border.
        scroller.scrollTop = scroller.scrollHeight;
    }, [showNote, focusNote]);

    useEffect(() => {
        const flow = flowRef.current;
        const scroller = findScrollContainer(flow);
        if (!flow || !scroller) return;

        const doc = flow.ownerDocument;
        const win = doc.defaultView ?? window;
        let raf = 0;
        let recentFocusUntil = 0;
        let lastScrollerHeight = scroller.clientHeight;
        let lastViewportHeight = win.visualViewport?.height ?? win.innerHeight;
        let lastSelectionNode: Node | null = null;
        let lastSelectionOffset = -1;

        const reveal = () => revealFocusedField(flow, scroller);
        const scheduleReveal = () => {
            win.cancelAnimationFrame(raf);
            raf = win.requestAnimationFrame(() => {
                raf = 0;
                reveal();
            });
        };

        const fieldObserver =
            typeof ResizeObserver !== 'undefined'
                ? new ResizeObserver(() => {
                      if (focusedEditableIn(flow)) scheduleReveal();
                  })
                : null;

        const syncObservedField = () => {
            fieldObserver?.disconnect();
            const editable = focusedEditableIn(flow);
            if (!editable || !fieldObserver) return;
            fieldObserver.observe(editable);
            const container = editable.closest<HTMLElement>(FIELD_CONTAINER_SELECTOR);
            if (container && container !== editable) fieldObserver.observe(container);
        };

        const onFocusIn = () => {
            if (!focusedEditableIn(flow)) return;
            recentFocusUntil = Date.now() + 600;
            syncObservedField();
            reveal();
            scheduleReveal();
        };

        const onFocusOut = (event: FocusEvent) => {
            const next = event.relatedTarget;
            if (next instanceof HTMLElement && flow.contains(next) && next.closest(EDITABLE_SELECTOR)) return;
            fieldObserver?.disconnect();
        };

        const onInput = (event: Event) => {
            if (event.target instanceof HTMLElement && event.target.closest(EDITABLE_SELECTOR)) {
                scheduleReveal();
            }
        };

        const onSelectionChange = () => {
            const editable = focusedEditableIn(flow);
            if (!editable) return;
            if (editable instanceof HTMLTextAreaElement) {
                const start = editable.selectionStart ?? -1;
                const end = editable.selectionEnd ?? -1;
                if (start !== end) return;
                if (lastSelectionNode === editable && lastSelectionOffset === end) return;
                lastSelectionNode = editable;
                lastSelectionOffset = end;
                scheduleReveal();
                return;
            }
            const selection = doc.getSelection();
            if (!selection || !selection.isCollapsed || selection.rangeCount === 0) return;
            if (!selection.anchorNode || !editable.contains(selection.anchorNode)) return;
            if (lastSelectionNode === selection.anchorNode && lastSelectionOffset === selection.anchorOffset) return;
            lastSelectionNode = selection.anchorNode;
            lastSelectionOffset = selection.anchorOffset;
            scheduleReveal();
        };

        const scrollerObserver =
            typeof ResizeObserver !== 'undefined'
                ? new ResizeObserver(() => {
                      const nextHeight = scroller.clientHeight;
                      const shrunk = nextHeight < lastScrollerHeight - 1;
                      lastScrollerHeight = nextHeight;
                      if ((shrunk || Date.now() < recentFocusUntil) && focusedEditableIn(flow)) {
                          scheduleReveal();
                      }
                  })
                : null;
        scrollerObserver?.observe(scroller);

        const onViewportResize = () => {
            const nextHeight = win.visualViewport?.height ?? win.innerHeight;
            const shrunk = nextHeight < lastViewportHeight - 1;
            lastViewportHeight = nextHeight;
            if ((shrunk || Date.now() < recentFocusUntil) && focusedEditableIn(flow)) {
                scheduleReveal();
            }
        };

        flow.addEventListener('focusin', onFocusIn);
        flow.addEventListener('focusout', onFocusOut);
        flow.addEventListener('input', onInput);
        doc.addEventListener('selectionchange', onSelectionChange);
        win.visualViewport?.addEventListener('resize', onViewportResize);
        win.addEventListener('resize', onViewportResize);
        syncObservedField();

        return () => {
            win.cancelAnimationFrame(raf);
            fieldObserver?.disconnect();
            scrollerObserver?.disconnect();
            flow.removeEventListener('focusin', onFocusIn);
            flow.removeEventListener('focusout', onFocusOut);
            flow.removeEventListener('input', onInput);
            doc.removeEventListener('selectionchange', onSelectionChange);
            win.visualViewport?.removeEventListener('resize', onViewportResize);
            win.removeEventListener('resize', onViewportResize);
        };
    }, [question.questionId]);

    useEffect(() => {
        setActiveIndex(current => Math.min(current, Math.max(0, questions.length - 1)));
    }, [questions.length]);

    useEffect(() => {
        return () => {
            if (highlightTimer.current !== null) clearTimeout(highlightTimer.current);
            pendingFocusCleanup.current?.();
        };
    }, []);

    useEffect(() => {
        if (questions.length <= 1) return;
        const scroller = findScrollContainer(flowRef.current);
        if (!scroller) return;

        let raf = 0;
        const syncFromScroll = () => {
            if (Date.now() < programmaticUntil.current) return;
            if (scroller.clientHeight === 0) return;

            const topEdge = scroller.getBoundingClientRect().top + 48;
            let current = 0;
            for (let i = 0; i < questions.length; i++) {
                const node = questionRefs.current[i];
                if (!node) continue;
                if (node.getBoundingClientRect().top <= topEdge) current = i;
                else break;
            }
            setActiveIndex(current);
        };

        const onScroll = () => {
            cancelAnimationFrame(raf);
            raf = requestAnimationFrame(syncFromScroll);
        };

        scroller.addEventListener('scroll', onScroll, { passive: true });
        return () => {
            cancelAnimationFrame(raf);
            scroller.removeEventListener('scroll', onScroll);
        };
    }, [questions.length]);

    const jumpToQuestion = (index: number) => {
        pendingFocusCleanup.current?.();
        const clamped = Math.max(0, Math.min(questions.length - 1, index));
        programmaticUntil.current = Date.now() + 900;
        if (highlightTimer.current !== null) clearTimeout(highlightTimer.current);
        // Drawn before the scroll starts: at the first and the last question the pressed arrow becomes disabled and loses focus, and React then puts the scroll
        // position back where it was, which would stop a smooth scroll that is already under way.
        flushSync(() => {
            setActiveIndex(clamped);
            setHighlightedIndex(clamped);
        });
        highlightTimer.current = window.setTimeout(() => setHighlightedIndex(null), 1100);
        scrollQuestionIntoContainer(flowRef.current, questionRefs.current[clamped], 'start');
    };

    const plainFor = (q: NormalizedQuestion): OwnAnswer => {
        const value = customByQuestion[q.id] ?? '';
        return {
            render: controls => (
                <Textarea
                    variant="inline"
                    size="md"
                    autoResize
                    rows={2}
                    className={styles.plain}
                    textareaClassName={styles.field}
                    aria-label={m.desktop_conversation_your_own_answer()}
                    placeholder={controls.placeholder ?? m.desktop_conversation_write_it_here()}
                    ref={element => {
                        fieldRefs.current[q.id] = element;
                    }}
                    value={value}
                    onChange={text => {
                        cancelTimeout();
                        setCustomByQuestion(prev => ({ ...prev, [q.id]: text }));
                        controls.onFocus();
                    }}
                    onFocus={controls.onFocus}
                    // Enter sends, Shift+Enter starts a new line.
                    onKeyDown={event => {
                        if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;

                        event.preventDefault();

                        if (!event.repeat) controls.onSubmit();
                    }}
                />
            ),
            empty: value.trim() === '',
            focus: () => fieldRefs.current[q.id]?.focus({ preventScroll: true }),
            take: () => (value.trim() === '' ? undefined : { answer: value.trim() }),
            clear: () => setCustomByQuestion(prev => ({ ...prev, [q.id]: '' })),
        };
    };

    const ownFor = (q: NormalizedQuestion): OwnAnswer => {
        if (provided && questions.length === 1) return provided;
        if (contextOwn) return contextOwn.forQuestion ? contextOwn.forQuestion(q.id) : contextOwn.own;
        return plainFor(q);
    };

    const plainSubNoteFor = (q: NormalizedQuestion): OwnAnswer => {
        const value = noteByQuestion[q.id] ?? '';
        return {
            render: controls => (
                <Textarea
                    variant="inline"
                    size="md"
                    autoResize
                    rows={1}
                    className={styles.plain}
                    textareaClassName={styles.field}
                    aria-label={controls.label ?? m.desktop_question_note_label()}
                    placeholder={controls.placeholder ?? m.desktop_question_add_note_to_choice()}
                    autoFocus={controls.autoFocus}
                    ref={element => {
                        subNoteFieldRefs.current[q.id] = element;
                    }}
                    value={value}
                    onChange={text => {
                        cancelTimeout();
                        setNoteByQuestion(prev => ({ ...prev, [q.id]: text }));
                        controls.onFocus();
                    }}
                    onFocus={controls.onFocus}
                    onKeyDown={event => {
                        if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
                        event.preventDefault();
                        if (!event.repeat) controls.onSubmit();
                    }}
                />
            ),
            empty: value.trim() === '',
            focus: () => subNoteFieldRefs.current[q.id]?.focus({ preventScroll: true }),
            take: () => (value.trim() === '' ? undefined : { answer: value.trim() }),
            clear: () => setNoteByQuestion(prev => ({ ...prev, [q.id]: '' })),
        };
    };

    const subNoteFor = (q: NormalizedQuestion): OwnAnswer | undefined => {
        if (!acceptsSubNotes) return undefined;
        if (contextOwn?.noteForQuestion) return contextOwn.noteForQuestion(q.id);
        return plainSubNoteFor(q);
    };

    const hasPresetPick = (q: NormalizedQuestion) => (selection[q.id] ?? []).some(id => id !== CUSTOM_ID);

    const hasDraftInteraction = Boolean(
        contextOwn?.uploading ||
            note?.uploading ||
            (note && !note.empty) ||
            (contextOwn && !contextOwn.own.empty) ||
            questions.some(q => {
                const slot = ownFor(q);
                const subNote = subNoteFor(q);
                return (
                    !slot.empty || Boolean(slot.uploading) || Boolean(subNote && (!subNote.empty || subNote.uploading))
                );
            })
    );

    useEffect(() => {
        const wasDraft = prevHasDraftRef.current;
        prevHasDraftRef.current = hasDraftInteraction;
        if (hasDraftInteraction && !wasDraft && activeAutoAnswerAt !== undefined) {
            cancelTimeout();
        }
    }, [hasDraftInteraction, activeAutoAnswerAt, cancelTimeout]);

    // Persist partial selections and plain-field text across chat switches, dropping when back at initial state.
    useEffect(() => {
        if (answered.current) return;

        const atBaseline = questions.every(
            q =>
                (customByQuestion[q.id] ?? '') === '' &&
                (noteByQuestion[q.id] ?? '') === '' &&
                JSON.stringify(selection[q.id]) === JSON.stringify(baseline[q.id])
        );

        if (atBaseline) {
            dropQuestionDraft(question.questionId);
        } else {
            const cleanSelected: Record<string, string[]> = {};
            for (const [id, ids] of Object.entries(selectedByQuestion)) {
                if (ids !== undefined) cleanSelected[id] = ids;
            }
            saveQuestionDraft(
                question.questionId,
                draftByPlace({ selectedByQuestion: cleanSelected, customByQuestion, noteByQuestion }, questions)
            );
        }
    }, [question.questionId, questions, selection, baseline, selectedByQuestion, customByQuestion, noteByQuestion]);

    const readAnswers = (): Record<string, ResolvedQuestionAnswer | undefined> =>
        Object.fromEntries(
            questions.map(q => {
                const own = ownFor(q);
                return [q.id, resolveQuestionAnswer(q, selection[q.id] ?? [], own.blocked ? undefined : own.take())];
            })
        );

    const resolvedByQuestion = readAnswers();
    const unanswered = questions.filter(q => !resolvedByQuestion[q.id]);
    const answeredCount = questions.length - unanswered.length;
    const selectedOwnAnswers = questions.filter(q => selection[q.id]?.includes(CUSTOM_ID)).map(ownFor);
    const activeSubNotes = questions.flatMap(q => {
        const subNote = subNoteFor(q);
        if (!subNote || (!hasPresetPick(q) && subNote.empty)) return [];
        return [subNote];
    });
    const anyUploading =
        Boolean(contextOwn?.uploading || note?.uploading) ||
        selectedOwnAnswers.some(own => own.uploading) ||
        activeSubNotes.some(subNote => subNote.uploading);
    const failedMessage =
        (note?.uploading ? undefined : note?.blocked) ??
        activeSubNotes.find(subNote => subNote.blocked && !subNote.uploading)?.blocked ??
        selectedOwnAnswers.find(own => own.blocked && !own.uploading)?.blocked;

    const whilePending = async (action: (fields: OwnAnswer[]) => Promise<void>) => {
        if (isQuestionPending(question.questionId)) return;
        const fields = questions.map(ownFor);
        for (const q of questions) {
            const subNote = subNoteFor(q);
            if (subNote) fields.push(subNote);
        }
        if (note) fields.push(note);
        setQuestionPending(question.questionId, true);
        for (const field of fields) field.invalidatePaste?.();
        try {
            await action(fields);
        } finally {
            setQuestionPending(question.questionId, false);
        }
    };

    const submit = async () => {
        if (!canSubmit || isQuestionPending(question.questionId) || anyUploading || failedMessage) return;

        // Rich drafts only redraw the panel when their empty state changes. Read the current text at submission.
        const answers = readAnswers();
        const firstMissing = questions.find(q => !answers[q.id]);
        if (firstMissing) {
            pendingFocusCleanup.current?.();
            const missingIndex = questions.indexOf(firstMissing);
            programmaticUntil.current = Date.now() + 900;
            // Draw the invalid state and footer controls before scrolling so the block's final height is measured and
            // React's commit does not cancel the smooth scroll.
            flushSync(() => {
                setSendRefused(true);
                setActiveIndex(missingIndex);
            });
            const block = questionRefs.current[missingIndex];
            const target =
                block?.querySelector<HTMLElement>('[role="row"]') ??
                block?.querySelector<HTMLElement>('[contenteditable="true"], textarea');
            const holder = block?.querySelector<HTMLElement>('[role="group"]') ?? block;
            // Move focus out of the previous field before starting the smooth scroll, without focusing a GridList row
            // yet: React Aria scrolls focused rows into view on keyboard modality (synchronously and on the next
            // animation frame), which cancels an in-progress smooth scroll.
            holder?.focus({ preventScroll: true });
            const scrolling = scrollQuestionIntoContainer(flowRef.current, block, 'center');
            const scroller = findScrollContainer(flowRef.current);
            if (!scrolling || !scroller) {
                target?.focus({ preventScroll: true });
                return;
            }
            if (!target) return;
            let settled = false;
            const cleanup = () => {
                if (settled) return;
                settled = true;
                scroller.removeEventListener('scrollend', finish);
                scroller.removeEventListener('wheel', cleanup);
                scroller.removeEventListener('pointerdown', cleanup);
                scroller.removeEventListener('touchstart', cleanup);
                window.clearTimeout(timer);
                pendingFocusCleanup.current = null;
            };
            const finish = () => {
                cleanup();
                if (
                    document.activeElement === holder &&
                    target.isConnected &&
                    isElementVisibleInScroller(scroller, target)
                ) {
                    target.focus({ preventScroll: true });
                }
            };
            const timer = window.setTimeout(finish, 700);
            scroller.addEventListener('scrollend', finish, { once: true });
            scroller.addEventListener('wheel', cleanup, { passive: true, once: true });
            scroller.addEventListener('pointerdown', cleanup, { passive: true, once: true });
            scroller.addEventListener('touchstart', cleanup, { passive: true, once: true });
            pendingFocusCleanup.current = cleanup;
            return;
        }

        await whilePending(async fields => {
            const taken = note?.take();
            const comment = taken && {
                text: taken.answer,
                ...(taken.attachmentIds?.length && { attachmentIds: taken.attachmentIds }),
            };
            const subNoteOf = (q: NormalizedQuestion): QuestionNoteInput | undefined => {
                const subNote = subNoteFor(q);
                if (!subNote || (!hasPresetPick(q) && subNote.empty)) return undefined;
                const takenSub = subNote.take();
                if (!takenSub) return undefined;
                return {
                    text: takenSub.answer,
                    ...(takenSub.attachmentIds?.length && { attachmentIds: takenSub.attachmentIds }),
                };
            };
            let accepted: boolean | void;
            if (questions.length === 1) {
                const onlyQuestion = questions[0]!;
                const only = answers[onlyQuestion.id]!;
                const onlySubNote = subNoteOf(onlyQuestion);
                if (onlySubNote && question.questions?.length === 1 && onAnswerQuestions) {
                    accepted = await onAnswerQuestions({ [onlyQuestion.id]: { ...only, note: onlySubNote } });
                } else if (onAnswer) {
                    const fallbackNote = comment ?? onlySubNote;
                    accepted = await (fallbackNote
                        ? onAnswer(only.answer, only.attachmentIds, fallbackNote)
                        : only.attachmentIds
                          ? onAnswer(only.answer, only.attachmentIds)
                          : onAnswer(only.answer));
                } else if (onAnswerQuestions) {
                    accepted = await onAnswerQuestions({
                        [onlyQuestion.id]: { ...only, ...(onlySubNote && { note: onlySubNote }) },
                    });
                } else return;
            } else if (onAnswerQuestions) {
                const payload: Record<string, QuestionEntryAnswerInput> = {};
                for (const q of questions) {
                    const subNote = subNoteOf(q);
                    payload[q.id] = { ...answers[q.id]!, ...(subNote && { note: subNote }) };
                }
                accepted = await (comment ? onAnswerQuestions(payload, comment) : onAnswerQuestions(payload));
            } else return;
            if (accepted === false) return;
            answered.current = true;
            dropQuestionDraft(question.questionId);
            for (const field of fields) field.clear();
        });
    };

    return (
        <form
            ref={flowRef as unknown as React.RefObject<HTMLFormElement>}
            className={styles.flow}
            onPointerMove={event => {
                if (activeAutoAnswerAt === undefined) return;
                const next = hasPointerMoved(event, pointerAnchorRef.current);
                pointerAnchorRef.current = next.anchor;
                if (next.moved) cancelTimeout();
            }}
            onPointerDown={() => cancelTimeout()}
            onWheel={() => cancelTimeout()}
            onTouchStart={() => cancelTimeout()}
            onKeyDown={event => {
                if (isActivityKey(event)) cancelTimeout();
            }}
            onSubmit={event => {
                event.preventDefault();
                void submit();
            }}
        >
            <For each={questions}>
                {(q, index) => {
                    const copy = askQuestionCopy(q.prompt, q.multiSelect);
                    const isAnswered = Boolean(resolvedByQuestion[q.id]);
                    const isOpen = sendRefused && !isAnswered;
                    const own = ownFor(q);
                    const wrappedOwn: OwnAnswer = {
                        ...own,
                        render: controls =>
                            own.render({
                                ...controls,
                                onSubmit: () => void submit(),
                            }),
                    };
                    const rawSubNote = subNoteFor(q);
                    const wrappedSubNote: OwnAnswer | undefined = rawSubNote && {
                        ...rawSubNote,
                        render: controls =>
                            rawSubNote.render({
                                ...controls,
                                onSubmit: () => void submit(),
                            }),
                    };

                    return (
                        <div
                            key={q.id}
                            ref={element => {
                                questionRefs.current[index] = element;
                            }}
                            className={styles.question}
                            inert={isPending}
                            data-invalid={isOpen ? '' : undefined}
                            data-highlighted={highlightedIndex === index ? '' : undefined}
                            onFocusCapture={() => {
                                programmaticUntil.current = Math.max(programmaticUntil.current, Date.now() + 150);
                                setActiveIndex(index);
                            }}
                        >
                            <QuestionProse
                                title={copy.title}
                                description={q.description}
                                note={copy.note}
                                itemId={index === 0 ? itemId : undefined}
                                active={!isAnswered}
                                label={questionBadgeLabel(q, index, questions.length)}
                            />
                            <QuestionOptionsCard
                                question={q}
                                title={copy.title}
                                selectedIds={selection[q.id] ?? []}
                                onSelectionChange={ids => {
                                    cancelTimeout();
                                    setSelectedByQuestion(prev => ({ ...prev, [q.id]: ids }));
                                }}
                                own={wrappedOwn}
                                questionNote={wrappedSubNote}
                                onInteract={cancelTimeout}
                            />
                            <Show when={isOpen}>
                                <Text variant="sm" color="danger" role="alert">
                                    {m.desktop_answer_continue()}
                                </Text>
                            </Show>
                        </div>
                    );
                }}
            </For>

            {showNote && note && (
                <div ref={noteField} className={styles.roundNote} data-round-note="" inert={isPending}>
                    {note.render({
                        selected: true,
                        variant: 'note',
                        label: m.desktop_conversation_additional_note(),
                        placeholder: m.desktop_conversation_additional_note(),
                        autoFocus: focusNote,
                        onFocus: cancelTimeout,
                        onSubmit: () => void submit(),
                    })}
                </div>
            )}

            {note && !showNote && (
                <Button
                    type="button"
                    size="sm"
                    variant="filling"
                    color="secondary"
                    className={styles.addNote}
                    isDisabled={isPending}
                    onPress={() => {
                        cancelTimeout();
                        setNoteOpen(true);
                    }}
                >
                    <Plus aria-hidden />
                    {m.desktop_conversation_add_a_note()}
                </Button>
            )}

            <Show when={failedMessage}>
                {message => (
                    <Text variant="sm" color="danger" role="alert">
                        {message}
                    </Text>
                )}
            </Show>

            <div className={styles.footer} data-question-footer="">
                <Show when={questions.length > 1 || activeAutoAnswerAt !== undefined}>
                    <div className={styles.footerNav}>
                        <Show when={questions.length > 1}>
                            <div className={styles.navButtons}>
                                <Button
                                    type="button"
                                    size="sm"
                                    variant="filling"
                                    iconOnly
                                    aria-label={m.desktop_conversation_previous_question()}
                                    tooltip={m.desktop_conversation_previous_question()}
                                    isDisabled={activeIndex <= 0}
                                    preventFocusOnPress
                                    onPress={() => jumpToQuestion(activeIndex - 1)}
                                >
                                    <StepChevronUp />
                                </Button>
                                <Button
                                    type="button"
                                    size="sm"
                                    variant="filling"
                                    iconOnly
                                    aria-label={m.desktop_conversation_next_question()}
                                    tooltip={m.desktop_conversation_next_question()}
                                    isDisabled={activeIndex >= questions.length - 1}
                                    preventFocusOnPress
                                    onPress={() => jumpToQuestion(activeIndex + 1)}
                                >
                                    <StepChevronDown />
                                </Button>
                            </div>
                        </Show>
                        {/* One place for both: the countdown runs only until the first answer, so until then the count has nothing to say. */}
                        {activeAutoAnswerAt !== undefined ? (
                            <Text variant="xs" color="secondary" className={styles.footerStatus} aria-live="off">
                                {autoAnswerCountdown(activeAutoAnswerAt - now)}
                            </Text>
                        ) : (
                            questions.length > 1 && (
                                <Text variant="xs" color="secondary" className={styles.footerStatus} aria-live="polite">
                                    {m.desktop_question_answered_count({
                                        answered: answeredCount,
                                        total: questions.length,
                                    })}
                                </Text>
                            )
                        )}
                    </div>
                </Show>
                <div className={styles.footerActions}>
                    {onCancel && (
                        <Button
                            size="sm"
                            variant="filling"
                            isDisabled={isPending || cancelBlocked}
                            tooltip={
                                cancelBlocked ? m.desktop_conversation_wait_until_the_files_are_uploaded() : undefined
                            }
                            onPress={() => {
                                void whilePending(async () => {
                                    await onCancel();
                                    dropQuestionDraft(question.questionId);
                                });
                            }}
                        >
                            {m.common_cancel()}
                        </Button>
                    )}
                    <Button
                        type="submit"
                        color="primary"
                        size="sm"
                        iconOnly
                        rounded
                        isDisabled={!canSubmit || anyUploading}
                        isPending={isPending}
                        spinnerPlacement="none"
                        aria-label={m.desktop_conversation_next()}
                        tooltip={
                            anyUploading
                                ? m.desktop_conversation_wait_until_the_files_are_uploaded()
                                : (failedMessage ?? m.desktop_conversation_send())
                        }
                    >
                        {isPending ? <ComposerButtonRing /> : <SendBold className={styles.sendIcon} />}
                    </Button>
                </div>
            </div>
        </form>
    );
}

/** Answered question cards kept inline in the stream: chosen rows stay visible while unpicked rows collapse behind a toggle. */
export function AnsweredQuestion({ question, itemId }: { question: QuestionBody; itemId?: string }) {
    const questions = useMemo(() => normalizeQuestions(question), [question]);
    const { taskOfKey, skillOfName, chatOfId } = use(StreamLinksContext);

    return (
        <div className={styles.flow} data-slot="question-answered">
            <For each={questions}>
                {(q, index) => {
                    const copy = askQuestionCopy(q.prompt, false);
                    const entry: QuestionEntryAnswer = question.answers?.[q.id] ?? {
                        answer: question.answer ?? '',
                        attachments: question.attachments,
                    };
                    const attachments = entry.attachments ?? [];
                    const { ids, customText } = askAnswerSelection(q, entry.answer, attachments);

                    return (
                        <div key={q.id} className={styles.question}>
                            <QuestionProse
                                title={copy.title}
                                description={q.description}
                                itemId={index === 0 ? itemId : undefined}
                                answered
                                label={questionBadgeLabel(q, index, questions.length)}
                            />
                            <QuestionOptionsCard
                                question={q}
                                title={copy.title}
                                selectedIds={ids}
                                onSelectionChange={noop}
                                answered
                                answeredText={customText}
                                answeredAttachments={attachments}
                                answeredNote={entry.note}
                            />
                        </div>
                    );
                }}
            </For>
            {question.note && (
                <div className={styles.roundNote} data-answered="" data-slot="question-note">
                    <Text variant="sm" color="secondary" className={styles.roundNoteLabel}>
                        {m.desktop_conversation_additional_note()}
                    </Text>
                    {question.note.text.trim() !== '' && (
                        <div className={styles.roundNoteText} data-slot="question-note-text">
                            <Markdown
                                text={personMarkdown(question.note.text, { taskOfKey, skillOfName, chatOfId })}
                                fromPerson
                            />
                        </div>
                    )}
                    <AnsweredFiles attachments={question.note.attachments ?? []} />
                </div>
            )}
            {question.answeredBy && (
                <div className={styles.prose}>
                    <AuthorLine author={question.answeredBy} answered />
                </div>
            )}
            {question.autoAnswered && (
                <Text variant="xs" color="secondary" className={styles.prose}>
                    {question.autoAnsweredAfterMinutes !== undefined
                        ? m.desktop_question_auto_answered_after({ count: question.autoAnsweredAfterMinutes })
                        : m.desktop_question_auto_answered()}
                </Text>
            )}
        </div>
    );
}

function CancelledQuestionCard({ question }: { question: NormalizedQuestion }) {
    const previewed = useMemo(
        () => question.options.filter((option): option is PreviewedOption => !!option.preview),
        [question.options]
    );
    const asCards = previewed.length > 0;
    const [openPreviewId, setOpenPreviewId] = useState<string>();

    if (question.options.length === 0) return null;

    return (
        <>
            <div className={styles.card}>
                <div
                    className={cn(styles.cancelledList, asCards && styles.cancelledCards)}
                    style={asCards ? cardColumns(question.options.length) : undefined}
                >
                    {question.options.map((option, optIndex) => (
                        <div className={styles.cancelledOption} key={option.id} data-option-id={option.id}>
                            {asCards && option.preview && (
                                <div className={styles.optionPreview}>
                                    <OptionPreview
                                        option={option as PreviewedOption}
                                        onOpen={() => setOpenPreviewId(option.id)}
                                    />
                                </div>
                            )}
                            <Text variant="sm" className={styles.optionIcon} aria-hidden>
                                <AskOptionMarker number={optIndex + 1} multiSelect={question.multiSelect} />
                            </Text>
                            <div className={styles.optionLabel}>
                                <span>
                                    {option.recommended ? <WithRecommendedMark label={option.label} /> : option.label}
                                </span>
                                {option.description && (
                                    <Text variant="sm" color="secondary" className={styles.optionDescription}>
                                        {option.description}
                                    </Text>
                                )}
                            </div>
                        </div>
                    ))}
                </div>
            </div>
            {previewed.length > 0 && (
                <OptionPreviewDialog options={previewed} openId={openPreviewId} onOpenChange={setOpenPreviewId} />
            )}
        </>
    );
}

/** The options of a closed or cancelled question remain visible without selection controls. */
export function CancelledQuestionOptions({
    question,
    itemId,
    note = m.desktop_question_cancelled(),
}: {
    question: QuestionBody;
    itemId?: string;
    note?: string;
}) {
    const questions = useMemo(() => normalizeQuestions(question), [question]);

    return (
        <div className={styles.cancelled}>
            <div className={styles.flow}>
                <For each={questions}>
                    {(q, index) => {
                        const copy = askQuestionCopy(q.prompt, false);

                        return (
                            <div key={q.id} className={styles.question}>
                                <QuestionProse
                                    title={copy.title}
                                    description={q.description}
                                    itemId={index === 0 ? itemId : undefined}
                                    label={questionBadgeLabel(q, index, questions.length)}
                                />
                                <CancelledQuestionCard question={q} />
                            </div>
                        );
                    }}
                </For>
            </div>
            <Text variant="sm" color="secondary" className={styles.prose}>
                {note}
            </Text>
        </div>
    );
}

/** Whole minutes, and seconds only in the last one. */
function noop() {}

const EDITABLE_SELECTOR = '[contenteditable="true"], textarea';
const FIELD_CONTAINER_SELECTOR = '[data-own-answer], [data-question-note-tray], [data-round-note]';

function focusedEditableIn(flow: HTMLElement): HTMLElement | null {
    const active = flow.ownerDocument.activeElement;
    if (!(active instanceof HTMLElement) || !flow.contains(active)) return null;
    const editable = active.closest<HTMLElement>(EDITABLE_SELECTOR);
    return editable && flow.contains(editable) ? editable : null;
}

function isNonZeroRect(rect: DOMRect | null | undefined): rect is DOMRect {
    return Boolean(rect && (rect.height > 0 || rect.top !== 0 || rect.bottom !== 0));
}

function activeCaretRect(editable: HTMLElement): DOMRect | null {
    if (editable instanceof HTMLTextAreaElement) return null;
    const selection = editable.ownerDocument.getSelection();
    if (!selection || selection.rangeCount === 0) return null;
    const range = selection.getRangeAt(0);
    if (!editable.contains(range.startContainer)) return null;

    const rects = range.getClientRects();
    if (rects.length > 0) {
        const last = rects[rects.length - 1];
        if (isNonZeroRect(last)) return last;
    }
    const bounds = range.getBoundingClientRect();
    if (isNonZeroRect(bounds)) return bounds;

    // Empty paragraphs in ProseMirror (e.g. `<p><br></p>`) can return a zero range rect: measure the block itself.
    const node = range.startContainer;
    const element = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
    if (element && element !== editable && editable.contains(element)) {
        const rect = element.getBoundingClientRect();
        if (rect.height > 0) return rect;
    }
    return null;
}

/**
 * Keeps the focused `Other`, per-question comment, or round note caret above the sticky footer as the field grows
 * or as a mobile virtual keyboard shrinks the stream scrollport.
 */
function revealFocusedField(flow: HTMLElement, scroller: HTMLElement): void {
    const editable = focusedEditableIn(flow);
    if (!editable) return;

    const container = editable.closest<HTMLElement>(FIELD_CONTAINER_SELECTOR) ?? editable;

    // First keep the caret visible inside a maxed-out scrollable editor.
    if (editable.clientHeight > 0 && editable.scrollHeight > editable.clientHeight) {
        const innerCaret = activeCaretRect(editable);
        const editRect = editable.getBoundingClientRect();
        if (innerCaret && editRect.height > 0) {
            if (innerCaret.bottom > editRect.bottom) {
                editable.scrollTop += Math.ceil(innerCaret.bottom - editRect.bottom);
            } else if (innerCaret.top < editRect.top) {
                editable.scrollTop -= Math.ceil(editRect.top - innerCaret.top);
            }
        }
    }

    const scrollRect = scroller.getBoundingClientRect();
    if (scrollRect.height <= 0) return;

    const footer = flow.querySelector<HTMLElement>('[data-question-footer]');
    const footerRect = footer?.getBoundingClientRect();
    // Reserve the sticky footer's band whenever the footer is stuck at the bottom edge or sits below the fold
    // (where it will stick as soon as we scroll down to reveal the field), but not when unstuck above the bottom.
    const footerHeight =
        footerRect && footerRect.height > 0 && footerRect.bottom >= scrollRect.bottom - 1 ? footerRect.height : 0;
    const unobstructedBottom = Math.max(scrollRect.top, scrollRect.bottom - footerHeight);
    const visibleHeight = unobstructedBottom - scrollRect.top;
    if (visibleHeight <= 0) return;

    const caret = activeCaretRect(editable);
    const boxRect = container.getBoundingClientRect();

    let targetTop: number;
    let targetBottom: number;
    if (caret) {
        const nearBoxBottom = boxRect.height > 0 && caret.bottom >= boxRect.bottom - 40;
        targetTop = caret.top;
        targetBottom =
            nearBoxBottom && boxRect.bottom - caret.top <= visibleHeight - 24
                ? Math.max(caret.bottom, boxRect.bottom)
                : caret.bottom;
    } else {
        if (!isNonZeroRect(boxRect)) return;
        if (boxRect.height <= visibleHeight - 16) {
            targetTop = boxRect.top;
            targetBottom = boxRect.bottom;
        } else if (editable instanceof HTMLTextAreaElement) {
            const length = editable.value.length;
            const pos = editable.selectionEnd ?? length;
            if (pos >= length - 1) {
                targetBottom = boxRect.bottom;
                targetTop = Math.max(boxRect.top, boxRect.bottom - 32);
            } else if (pos === 0) {
                targetTop = boxRect.top;
                targetBottom = Math.min(boxRect.bottom, boxRect.top + 32);
            } else {
                const lines = editable.value.split('\n').length;
                const currentLine = editable.value.slice(0, pos).split('\n').length;
                const ratio = lines > 1 ? (currentLine - 1) / (lines - 1) : pos / Math.max(1, length);
                const approxY = boxRect.top + ratio * Math.max(0, boxRect.height - 24);
                targetTop = approxY;
                targetBottom = Math.min(boxRect.bottom, approxY + 24);
            }
        } else {
            targetBottom = boxRect.bottom;
            targetTop = Math.max(boxRect.top, boxRect.bottom - 32);
        }
    }

    const targetHeight = Math.max(0, targetBottom - targetTop);
    const room = Math.max(0, visibleHeight - targetHeight);
    const bottomClearance = Math.min(24, room / 2);
    const topClearance = Math.min(16, room / 2);
    const safeBottom = unobstructedBottom - bottomClearance;
    const safeTop = scrollRect.top + topClearance;

    let delta = 0;
    if (targetBottom > safeBottom) delta = targetBottom - safeBottom;
    else if (targetTop < safeTop) delta = targetTop - safeTop;
    if (Math.abs(delta) <= 1) return;

    const maxTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
    const nextTop = Math.max(0, Math.min(scroller.scrollTop + delta, maxTop));
    if (Math.abs(nextTop - scroller.scrollTop) > 1) {
        scroller.scrollTop = nextTop;
    }
}

function findScrollContainer(element: HTMLElement | null): HTMLElement | null {
    let current = element?.parentElement ?? null;
    while (current) {
        const { overflowY } = getComputedStyle(current);
        if (overflowY === 'auto' || overflowY === 'scroll') return current;
        current = current.parentElement;
    }
    return null;
}

function isElementVisibleInScroller(scroller: HTMLElement, element: HTMLElement): boolean {
    const scrollRect = scroller.getBoundingClientRect();
    if (scrollRect.height <= 0) return true;
    const elementRect = element.getBoundingClientRect();
    return elementRect.top >= scrollRect.top && elementRect.bottom <= scrollRect.bottom;
}

function scrollQuestionIntoContainer(
    flow: HTMLElement | null,
    target: HTMLElement | undefined | null,
    align: 'start' | 'center'
): boolean {
    if (!target) return false;
    const scroller = findScrollContainer(flow);
    if (scroller && scroller.clientHeight > 0) {
        const scrollRect = scroller.getBoundingClientRect();
        const targetRect = target.getBoundingClientRect();
        const topClearance = Number.parseFloat(getComputedStyle(scroller).fontSize) * 1.5 || 24;
        const footerHeight = flow?.querySelector<HTMLElement>('[data-question-footer]')?.offsetHeight ?? 0;
        const visibleHeight = Math.max(0, scroller.clientHeight - footerHeight);
        const desiredTop =
            align === 'start'
                ? scroller.scrollTop + targetRect.top - scrollRect.top - topClearance
                : scroller.scrollTop +
                  targetRect.top -
                  scrollRect.top -
                  Math.max(topClearance, (visibleHeight - targetRect.height) / 2);
        const maxTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
        const nextTop = Math.max(0, Math.min(desiredTop, maxTop));
        const needsScroll = Math.abs(nextTop - scroller.scrollTop) > 1;
        if (typeof scroller.scrollTo === 'function') {
            scroller.scrollTo({ top: nextTop, behavior: 'smooth' });
            return needsScroll && Math.abs(nextTop - scroller.scrollTop) > 1;
        }
        scroller.scrollTop = nextTop;
        return false;
    }
    target.scrollIntoView?.({ behavior: 'smooth', block: align });
    return false;
}
