import { Button } from '@clowdy/components/Button';
import { PanelEmptyState, PanelLoadingState } from '@clowdy/components/Panel';
import { Scrollable } from '@clowdy/components/Scrollable';
import { Text } from '@clowdy/components/Text';
import { Textarea } from '@clowdy/components/Textarea';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { ArrowUp } from '@clowdy/icons/14';
import { observer } from 'mobx-react-lite';
import { useEffect, useMemo, useState } from 'react';

import { PlaceTransportProvider } from '../../daemon/usePlaceTransport';
import { normalizeQuestions } from '../../stream/questionModel';
import { StreamView } from '../../stream/StreamView';
import { reasonOf } from '../remote/remoteActions';
import { QuestionOfRun } from './AnswerParts';
import styles from './Automations.module.css';
import { answerForCloud, answerRun, askedOf, firstAnswer } from './answers';
import { AutomationChat } from './automationChat';
import { useAutomations } from './context';

import type {
    Attachment,
    AutomationQuestionCopy,
    AutomationRunDetail,
    QuestionEntryAnswerInput,
    QuestionNoteInput,
} from '@clowdy/protocol';
import type { CommandInput, Transport } from '../../daemon/transport';

/** The chat of a step with its question cards, and a box to write to the agent. Everyone with access to the Space reads and writes here. */
export const AutomationChatView = observer(function AutomationChatView({
    machineId,
    projectId,
    chatId,
    isWorking,
    isActive,
    run: owner,
    question,
}: {
    machineId: string;
    projectId: string | undefined;
    chatId: string;
    /** The agent is at work now. */
    isWorking: boolean;
    /** The step has not ended. */
    isActive: boolean;
    run: AutomationRunDetail;
    /** What this step asks a person now. Cloud takes the answer also when the chat cannot be read. */
    question: AutomationQuestionCopy | undefined;
}) {
    const { store } = useAutomations();
    const [chat, setChat] = useState<AutomationChat>();
    useEffect(() => {
        const opened = new AutomationChat(store, { machineId, projectId, chatId });
        const close = opened.open();
        setChat(opened);
        return close;
    }, [store, machineId, projectId, chatId]);

    // The stream reads its pictures the way the chat itself is read. Nothing else of the device is open here.
    const [images, links] = useMemo(() => {
        const id = encodeURIComponent;
        const getToolImage = (runId: string, itemId: string, imageId: string) =>
            store.api.deviceImage(machineId, `runs/${id(runId)}/items/${id(itemId)}/images/${id(imageId)}`);
        const attachmentBlob = ({ id: attachmentId }: Attachment) =>
            store.api.deviceImage(machineId, `projects/${id(projectId ?? '')}/attachments/${id(attachmentId)}`);
        const links = { attachmentBlob, machineContentUnavailable: true, toolImagesAvailable: true };
        return [{ getToolImage } as unknown as Transport, links] as const;
    }, [store, machineId, projectId]);

    if (!chat || (!chat.isRead && !chat.failure)) return <PanelLoadingState label={m.desktop_loading_chat()} />;
    if (chat.failure && chat.items.length === 0) {
        const retry = (
            <Button variant="bordered" onPress={() => chat.retry()}>
                {m.desktop_retry()}
            </Button>
        );
        return question ? (
            <Scrollable className={styles.scroll} contentClass={styles.offline} edgeFade>
                <div>
                    <Text as="p" variant="md" weight="medium">
                        {m.automation_chat_failed()}
                    </Text>
                    <Text as="p" variant="sm" color="secondary">
                        {chat.failure.message}
                    </Text>
                </div>
                <div>{retry}</div>
                <QuestionOfRun run={owner} asked={question} />
            </Scrollable>
        ) : (
            <PanelEmptyState title={m.automation_chat_failed()} description={chat.failure.message} action={retry} />
        );
    }

    const tried = async (work: Promise<void>): Promise<boolean> => {
        try {
            await work;
            return true;
        } catch (error) {
            toast.error({ title: m.automation_send_failed(), message: reasonOf(error) });
            return false;
        }
    };
    const run = (input: CommandInput) => tried(chat.command(input));
    const runId = chat.stream?.runId ?? '';

    const open = chat.items.findLast(
        ({ body }) => body.kind === 'question' && body.answer === undefined && body.state === undefined
    )?.body;
    const isAnswered = open?.kind === 'question' && firstAnswer(owner, open.questionId) !== undefined;
    /** The question of the run is answered through Cloud. Another lane's, which Cloud does not ask yet, and an answer with files go to the device. */
    const answer = (
        questionId: string,
        given: Record<string, QuestionEntryAnswerInput>,
        note: QuestionNoteInput | undefined,
        onDevice: () => Promise<boolean>
    ) => {
        const asked = askedOf(owner);
        const words =
            open?.kind === 'question' && open.questionId === questionId && asked?.questionId === questionId
                ? answerForCloud(open, asked, given, note)
                : undefined;
        return words ? answerRun(store, owner, words) : onDevice();
    };

    return (
        <div className={styles.chat}>
            <PlaceTransportProvider value={images}>
                <StreamView
                    links={links}
                    items={chat.items}
                    active={isActive}
                    working={isWorking}
                    history={
                        chat.stream?.olderBefore === undefined
                            ? undefined
                            : {
                                  loading: chat.stream.loadingOlder,
                                  error: chat.stream.error,
                                  load: () => chat.stream!.loadOlder(),
                              }
                    }
                    onAnswer={
                        isAnswered
                            ? undefined
                            : (questionId, words, attachmentIds, note) => {
                                  const [only] = open?.kind === 'question' ? normalizeQuestions(open) : [];
                                  return answer(
                                      questionId,
                                      only ? { [only.id]: { answer: words, attachmentIds } } : {},
                                      note,
                                      () =>
                                          run(
                                              note
                                                  ? {
                                                        type: 'run.answerWithNote',
                                                        runId,
                                                        questionId,
                                                        answer: words,
                                                        attachmentIds,
                                                        note,
                                                    }
                                                  : {
                                                        type: 'run.answer',
                                                        runId,
                                                        questionId,
                                                        answer: words,
                                                        attachmentIds,
                                                    }
                                          )
                                  );
                              }
                    }
                    onAnswerQuestions={
                        isAnswered
                            ? undefined
                            : (questionId, answers, note) =>
                                  answer(questionId, answers, note, () =>
                                      run(
                                          note
                                              ? { type: 'run.answerWithNote', runId, questionId, answers, note }
                                              : { type: 'run.answer', runId, questionId, answers }
                                      )
                                  )
                    }
                    onDecide={async (approvalId, decision) => {
                        await run({ type: 'run.decide', runId, approvalId, decision });
                    }}
                    emptyState={<PanelEmptyState label={m.automation_chat_empty()} />}
                />
            </PlaceTransportProvider>
            {isActive && chat.waiting.length > 0 && (
                <ul className={styles.waiting} aria-label={m.automation_chat_waiting()}>
                    {chat.waiting.map((text, index) => (
                        <li key={index}>
                            <Text variant="sm" wrap="anywhere">
                                {text}
                            </Text>
                            <Text variant="sm" color="secondary">
                                {m.automation_chat_waiting()}
                            </Text>
                        </li>
                    ))}
                </ul>
            )}
            <ChatBox isSending={chat.isSending} onSend={text => tried(chat.send(text))} />
        </div>
    );
});

function ChatBox({ isSending, onSend }: { isSending: boolean; onSend: (text: string) => Promise<boolean> }) {
    const [text, setText] = useState('');
    const isEmpty = text.trim() === '';
    const send = async () => {
        if (isEmpty || isSending) return;
        if (await onSend(text.trim())) setText('');
    };
    return (
        <form
            className={styles.box}
            onSubmit={event => {
                event.preventDefault();
                void send();
            }}
        >
            <Textarea
                autoResize
                rows={1}
                className={styles.boxField}
                aria-label={m.automation_chat_message()}
                placeholder={m.automation_chat_message()}
                value={text}
                onChange={setText}
                onKeyDown={event => {
                    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
                    event.preventDefault();
                    void send();
                }}
            />
            <Button
                type="submit"
                iconOnly
                aria-label={m.automation_chat_send()}
                isDisabled={isEmpty}
                isPending={isSending}
            >
                <ArrowUp />
            </Button>
        </form>
    );
}
