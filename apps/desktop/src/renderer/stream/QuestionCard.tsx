import { Text } from '@clowdy/components/Text';
import { use } from 'react';

import { AssistantMessage } from './AssistantMessage';
import { OwnAnswerContext } from './ownAnswerContext';
import styles from './QuestionCard.module.css';
import { QuestionPanel } from './QuestionPanel';
import { questionMarkdown } from './questionParts';
import { UserBubble } from './UserBubble';

import type { StreamItemBody } from '@clowdy/protocol';

type QuestionBody = Extract<StreamItemBody, { kind: 'question' }>;

export interface QuestionCardProps {
    question: QuestionBody;
    /** The stream item this question is, for the reading position the stream keeps. */
    itemId?: string;
    /** When the question was asked. */
    at: number;
    /** Called with the label of the chosen option, the person's own words, or `Skipped`, and the ids of the files that go with the words. Without it the question is read-only. */
    onAnswer?: (answer: string, attachmentIds?: string[]) => void | Promise<void>;
}

/**
 * A question in the stream (default mode), drawn as what it is in a conversation: the agent's words, which are Markdown like any message of its own, and under
 * them what the person can do with them: pick an option or write their own answer (`QuestionPanel`), with the composer out of the way while the run waits. Once
 * answered the answer stands under the question as the person's message, with its files.
 */
export function QuestionCard({ question, itemId, at, onAnswer }: QuestionCardProps) {
    const { text, answer, attachments, state } = question;
    const given = use(OwnAnswerContext);
    // The field of the chat's message box is for the question the chat waits on, not for an old one in the stream.
    const own = given?.questionId === question.questionId ? given.own : undefined;

    return (
        <div className={styles.question}>
            <AssistantMessage itemId={itemId} text={questionMarkdown(text)} at={at} />
            {answer !== undefined ? (
                <UserBubble text={answer} attachments={attachments} at={at} />
            ) : state ? (
                <Text variant="sm" color="secondary" className={styles.note}>
                    {state === 'preparing'
                        ? 'Stopping the agent…'
                        : state === 'expired'
                          ? 'Question expired'
                          : 'Question withdrawn'}
                </Text>
            ) : (
                <QuestionPanel question={question} onAnswer={onAnswer} own={own} />
            )}
        </div>
    );
}
