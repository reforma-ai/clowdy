import { Button } from '@clowdy/components/Button';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { Info } from '@clowdy/icons/14';
import { useState } from 'react';

import { usePlaceTransport } from '../../daemon/usePlaceTransport';
import { useRootStore } from '../../stores';
import { daemonAgentsState } from '../../stores/daemonScope';
import { openDeviceSettings } from '../settings/openDeviceSettings';
import { ProviderSignInDialog } from '../settings/providers/ProviderSignInDialog';
import { chatProvider } from './chatProvider';
import { isRunActive } from './chatRun';
import styles from './ReadOnlyNotice.module.css';
import { useHandoff } from './useHandoff';
import { useStopRun } from './useStopRun';

import type { Chat, Run } from '@clowdy/protocol';
import type { Transport } from '../../daemon/transport';

export interface ReadOnlyNoticeProps {
    chat: Chat;
    run: Run | undefined;
    /** What is wrong, from `chatWritability`: `Claude Code is turned off in Clowdy`. */
    message: string;
}

/**
 * Stands where the message box would be in a chat whose provider cannot run. It says what is wrong and that the conversation stays
 * readable, and offers the ways on: continue the work in a new chat by reference, or fix the provider in
 * Settings. The message box has the Stop button, so while the orchestrator still works the notice carries one too.
 */
export function ReadOnlyNotice({ chat, run, message }: ReadOnlyNoticeProps) {
    const root = useRootStore();
    const transport = usePlaceTransport({ projectId: chat.projectId, chatId: chat.id });
    const handOffChat = useHandoff(chat, run);
    const [signIn, setSignIn] = useState<{ agentId: string; transport: Transport }>();
    const agent = daemonAgentsState(root, transport).agents.find(candidate => candidate.id === chatProvider(chat, run));
    const canSignIn = agent?.enabled && agent.status === 'ready' && agent.signIn?.status === 'signed-out';
    const [isHandingOff, setIsHandingOff] = useState(false);
    const { stop, isStopping } = useStopRun(run);

    const handOff = async () => {
        setIsHandingOff(true);

        try {
            await handOffChat();
        } finally {
            setIsHandingOff(false);
        }
    };

    return (
        <section className={styles.notice} aria-label={m.desktop_conversation_this_chat_is_read_only()}>
            {signIn && (
                <ProviderSignInDialog
                    agentId={signIn.agentId}
                    transport={signIn.transport}
                    onClose={() => setSignIn(undefined)}
                />
            )}
            <span aria-hidden className={styles.icon}>
                <Info />
            </span>

            <div className={styles.body}>
                <div role="status" className={styles.message}>
                    <Text variant="heading-5">{message}</Text>
                    <Text variant="sm" color="secondary">
                        {m.desktop_readonly_conversation_help()}
                    </Text>
                </div>

                <div className={styles.actions}>
                    <Button color="primary" size="sm" isPending={isHandingOff} onPress={() => void handOff()}>
                        {m.desktop_conversation_hand_off_to_a_new_chat()}
                    </Button>
                    <Button
                        variant="bordered"
                        size="sm"
                        onPress={() =>
                            canSignIn
                                ? setSignIn({ agentId: agent.id, transport })
                                : openDeviceSettings(root, 'providers', transport)
                        }
                    >
                        {canSignIn
                            ? m.desktop_sign_in_to_name({ name: agent.name })
                            : m.desktop_settings_usage_open_providers()}
                    </Button>
                    {isRunActive(run) && (
                        <Button variant="bordered" size="sm" isPending={isStopping} onPress={stop}>
                            {m.desktop_conversation_stop()}
                        </Button>
                    )}
                </div>
            </div>
        </section>
    );
}
