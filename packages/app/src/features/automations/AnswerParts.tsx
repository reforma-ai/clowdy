import { Button } from '@clowdy/components/Button';
import { CopyButton } from '@clowdy/components/CopyButton';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { observer } from 'mobx-react-lite';
import { useEffect, useMemo } from 'react';

import { QuestionPanel } from '../../stream/QuestionPanel';
import styles from './Automations.module.css';
import { answerForCloud, answerRun, askedOf, keepWhatWasTyped, questionBodyOf } from './answers';
import { useAutomations } from './context';
import { PageNote } from './parts';

import type { AutomationQuestionCopy, AutomationRunDetail } from '@clowdy/protocol';

/** The question of a run as Cloud has it, to answer while the device and its chat are away. */
export function QuestionOfRun({ run, asked }: { run: AutomationRunDetail; asked: AutomationQuestionCopy }) {
    const { store } = useAutomations();
    // The same question comes with every read of the run, and the form would start anew with another object.
    const key = JSON.stringify(asked);
    const question = useMemo(() => questionBodyOf(JSON.parse(key) as AutomationQuestionCopy), [key]);
    return (
        <QuestionPanel
            key={asked.questionId}
            question={question}
            onAnswerQuestions={(given, note) => {
                const answer = answerForCloud(question, asked, given, note);
                return answer ? answerRun(store, run, answer) : false;
            }}
        />
    );
}

/** Keeps what the person typed for a question that somebody else has answered, or that closed. */
export function useTypedAnswers(run: AutomationRunDetail | undefined): void {
    const { store } = useAutomations();
    useEffect(() => {
        if (!run) return;
        keepWhatWasTyped(store, run, store.seenQuestions.get(run.id));
        const asked = askedOf(run)?.questionId;
        if (asked) store.seenQuestions.set(run.id, asked);
        else store.seenQuestions.delete(run.id);
    }, [store, run]);
}

/** Says what became of an answer that was not used, with its words. */
export const UnusedAnswerNote = observer(function UnusedAnswerNote({ runId }: { runId: string }) {
    const { store } = useAutomations();
    const unused = store.unusedAnswers.get(runId);
    if (!unused) return null;
    const { text, first } = unused;
    const title = !first
        ? m.automation_question_closed()
        : first.by?.userId === store.myUserId && first.by
          ? m.automation_answered_before()
          : first.by
            ? m.automation_answered_first({ name: first.by.name })
            : m.automation_answered_on_device();
    return (
        <PageNote
            title={title}
            action={
                <div className={styles.noteActions}>
                    {text && <CopyButton size="sm" value={text} />}
                    <Button
                        size="sm"
                        variant="filling"
                        color="secondary"
                        onPress={() => store.unusedAnswers.delete(runId)}
                    >
                        {m.common_close()}
                    </Button>
                </div>
            }
        >
            {text && (
                <>
                    {m.automation_answer_not_sent()}
                    <Text as="p" variant="sm" wrap="anywhere" whitespace="pre-line" className={styles.unused}>
                        {text}
                    </Text>
                </>
            )}
        </PageNote>
    );
});
