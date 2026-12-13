import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { use, useMemo } from 'react';

import { CancelledAnswerContext, OwnAnswerContext } from './ownAnswerContext';
import styles from './QuestionCard.module.css';
import { AnsweredQuestion, CancelledQuestionOptions, QuestionPanel, QuestionProse } from './QuestionPanel';
import { askQuestionCopy, normalizeQuestions, questionBadgeLabel } from './questionModel';

import type { StreamItemBody } from '@clowdy/protocol';

type QuestionBody = Extract<StreamItemBody, { kind: 'question' }>;

export interface QuestionCardProps {
    question: QuestionBody;
    /** The stream item this question is, for the reading position the stream keeps. */
    itemId?: string;
    /** When the question was asked. */
    at: number;
    /** Called with the chosen option or the person's own words and files (single question). Without it or `onAnswerQuestions` the question is read-only. */
    onAnswer?: (answer: string, attachmentIds?: string[]) => void | Promise<void>;
    /** Called with per-question answers keyed by sub-question id (multi-question). */
    onAnswerQuestions?: (answers: Record<string, { answer: string; attachmentIds?: string[] }>) => void | Promise<void>;
}

/**
 * A question in the stream (default mode): one or more question blocks with Markdown context and a bordered card of options each, plus Cancel and Send.
 * Once answered, the cards stay inline in the stream with the picked rows at full strength and unpicked rows faded.
 */
export function QuestionCard({ question, itemId, onAnswer, onAnswerQuestions }: QuestionCardProps) {
    const { answer, state } = question;
    const given = use(OwnAnswerContext);
    const cancelledAnswer = use(CancelledAnswerContext);
    const questions = useMemo(() => normalizeQuestions(question), [question]);

    if (answer !== undefined) {
        return (
            <div className={styles.question}>
                <AnsweredQuestion question={question} itemId={itemId} />
            </div>
        );
    }

    if (state === 'dismissed') {
        return (
            <div className={styles.question}>
                <CancelledQuestionOptions question={question} itemId={itemId} />
                {cancelledAnswer?.(question.questionId)}
            </div>
        );
    }

    if (state) {
        return (
            <div className={styles.question}>
                {questions.map((q, index) => (
                    <QuestionProse
                        key={q.id}
                        title={askQuestionCopy(q.prompt, false).title}
                        description={q.description}
                        itemId={index === 0 ? itemId : undefined}
                        label={questionBadgeLabel(q, index, questions.length)}
                    />
                ))}
                <Text variant="sm" color="secondary" className={styles.note}>
                    {state === 'preparing'
                        ? m.desktop_conversation_stopping_the_agent()
                        : state === 'expired'
                          ? m.desktop_conversation_question_expired()
                          : m.desktop_conversation_question_withdrawn()}
                </Text>
            </div>
        );
    }

    return (
        <div className={styles.question} data-open-question={question.questionId}>
            <QuestionPanel
                question={question}
                itemId={itemId}
                onAnswer={onAnswer}
                onAnswerQuestions={onAnswerQuestions}
                own={given?.questionId === question.questionId && !given.forQuestion ? given.own : undefined}
                onCancel={given?.questionId === question.questionId ? given.cancel : undefined}
                cancelBlocked={given?.questionId === question.questionId ? given.cancelBlocked : undefined}
            />
        </div>
    );
}
