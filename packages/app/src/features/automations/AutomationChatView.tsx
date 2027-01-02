import { Button } from '@clowdy/components/Button';
import { PanelEmptyState, PanelLoadingState } from '@clowdy/components/Panel';
import { Textarea } from '@clowdy/components/Textarea';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { ArrowUp } from '@clowdy/icons/14';
import { observer } from 'mobx-react-lite';
import { useEffect, useState } from 'react';

import { StreamView } from '../../stream/StreamView';
import { reasonOf } from '../remote/remoteActions';
import styles from './Automations.module.css';
import { AutomationChat } from './automationChat';
import { useAutomations } from './context';

import type { CommandInput } from '../../daemon/transport';

/** The chat of a step with its question cards, and a box to write to the agent. Everyone with access to the Space reads and writes here. */
export const AutomationChatView = observer(function AutomationChatView({
    machineId,
    projectId,
    chatId,
    isWorking,
    isActive,
}: {
    machineId: string;
    projectId: string | undefined;
    chatId: string;
    /** The agent is at work now. */
    isWorking: boolean;
    /** The step has not ended. */
    isActive: boolean;
}) {
    const { store } = useAutomations();
    const [chat, setChat] = useState<AutomationChat>();
    useEffect(() => {
        const opened = new AutomationChat(store, { machineId, projectId, chatId });
        const close = opened.open();
        setChat(opened);
        return close;
    }, [store, machineId, projectId, chatId]);

    if (!chat || (!chat.isRead && !chat.failure)) return <PanelLoadingState label={m.desktop_loading_chat()} />;
    if (chat.failure && chat.items.length === 0)
        return (
            <PanelEmptyState
                title={m.automation_chat_failed()}
                description={chat.failure.message}
                action={
                    <Button variant="bordered" onPress={() => chat.retry()}>
                        {m.desktop_retry()}
                    </Button>
                }
            />
        );

    const run = async (input: CommandInput): Promise<boolean> => {
        try {
            await chat.command(input);
            return true;
        } catch (error) {
            toast.error({ title: m.automation_send_failed(), message: reasonOf(error) });
            return false;
        }
    };
    const runId = chat.stream?.runId ?? '';

    return (
        <div className={styles.chat}>
            <StreamView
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
                onAnswer={(questionId, answer, attachmentIds, note) =>
                    run(
                        note
                            ? { type: 'run.answerWithNote', runId, questionId, answer, attachmentIds, note }
                            : { type: 'run.answer', runId, questionId, answer, attachmentIds }
                    )
                }
                onAnswerQuestions={(questionId, answers, note) =>
                    run(
                        note
                            ? { type: 'run.answerWithNote', runId, questionId, answers, note }
                            : { type: 'run.answer', runId, questionId, answers }
                    )
                }
                onDecide={async (approvalId, decision) => {
                    await run({ type: 'run.decide', runId, approvalId, decision });
                }}
                emptyState={<PanelEmptyState label={m.automation_chat_empty()} />}
            />
            <ChatBox isSending={chat.isSending} onSend={text => run({ type: 'chat.send', chatId, text })} />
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
