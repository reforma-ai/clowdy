import * as m from '@clowdy/i18n/messages';
import { use } from 'react';

import { CancelledAnswerContext, OwnAnswerContext } from './ownAnswerContext';
import styles from './QuestionCard.module.css';
import { AnsweredQuestion, CancelledQuestionOptions, QuestionPanel, type QuestionPanelProps } from './QuestionPanel';

import type { StreamItemBody } from '@clowdy/protocol';

type QuestionBody = Extract<StreamItemBody, { kind: 'question' }>;

export interface QuestionCardProps extends Pick<QuestionPanelProps, 'onAnswer' | 'onAnswerQuestions'> {
    question: QuestionBody;
    /** The stream item this question is, for the reading position the stream keeps. */
    itemId?: string;
    /** When the question was asked. */
    at: number;
}

/**
 * A question in the stream (default mode): one or more question blocks with Markdown context and a bordered card of options each, plus Cancel and Send.
 * Once answered, the cards stay inline in the stream with the picked rows at full strength and unpicked rows faded.
 */
export function QuestionCard({ question, itemId, onAnswer, onAnswerQuestions }: QuestionCardProps) {
    const { answer, state } = question;
    const given = use(OwnAnswerContext);
    const cancelledAnswer = use(CancelledAnswerContext);

    if (answer !== undefined) {
        return (
            <div className={styles.question}>
                <AnsweredQuestion question={question} itemId={itemId} />
            </div>
        );
    }

    if (state) {
        const note =
            state === 'dismissed'
                ? m.desktop_question_cancelled()
                : state === 'preparing'
                  ? m.desktop_conversation_stopping_the_agent()
                  : state === 'expired'
                    ? m.desktop_conversation_question_expired()
                    : m.desktop_conversation_question_withdrawn();

        return (
            <div className={styles.question}>
                <CancelledQuestionOptions question={question} itemId={itemId} note={note} />
                {state !== 'preparing' && cancelledAnswer?.(question.questionId)}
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
                onCancelTimeout={given?.questionId === question.questionId ? given.cancelTimeout : undefined}
            />
        </div>
    );
}
