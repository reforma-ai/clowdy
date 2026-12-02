import { Box } from '@clowdy/components/Box';
import { Button } from '@clowdy/components/Button';
import { Text } from '@clowdy/components/Text';
import { errorMessage } from '@clowdy/lib';
import { when } from 'mobx';
import { useId } from 'react';

import { useRootStore } from '../../stores';
import { newChatDefaults, startingChoice } from '../chats/newChatDefaults';
import { useModelChoice } from '../chats/useModelChoice';
import styles from './GitHubSetup.module.css';
import { gitFactsOf } from './gitFacts';
import {
    claimGitHubSetup,
    failGitHubSetup,
    finishGitHubSetup,
    githubSetupKey,
    saveGitHubSetup,
    useGitHubSetupAttempt,
} from './githubSetupAttempt';

import type { PlaceFacts } from './gitFacts';

export const SETUP_REQUEST =
    'Please check GitHub CLI (gh) on the machine running the Clowdy daemon and help me install it or sign in to github.com with my GitHub account. Guide me through any interactive browser or device authorization. Do not ask me to share passwords or tokens in chat. Do not create a pull request or change unrelated repositories.';

const SETUP_FAILED = "Couldn't start the setup chat";

/** Starts a separate chat, leaving any existing new-chat draft untouched. */
export function GitHubSetup({ facts }: { facts: PlaceFacts }) {
    const root = useRootStore();
    const project = root.projectState(facts.key.projectId);
    const defaults = project ? startingChoice(project.project.settings, newChatDefaults) : {};
    const model = useModelChoice({
        chat: undefined,
        made: undefined,
        run: undefined,
        preferredEngine: defaults.engine,
    });
    const key = githubSetupKey(facts.key.projectId, facts.key.folderId);
    const attempt = useGitHubSetupAttempt(key);
    const busy = attempt?.running === true;
    const statusId = useId();
    const waitId = useId();
    const status = facts.access === 'no_gh' ? 'GitHub CLI is not installed' : 'GitHub CLI is not signed in';

    const start = () => {
        const choice = model.choice;

        if (busy || !choice || !project) return;

        const claimed = claimGitHubSetup(key);

        if (!claimed) return;

        void run(claimed.createId, claimed.sendId, claimed.chatId, choice);
    };

    const run = async (
        createId: string,
        sendId: string,
        chatId: string | undefined,
        choice: NonNullable<typeof model.choice>
    ) => {
        let current = { createId, sendId, chatId };

        try {
            if (!current.chatId) {
                const result = await root.command({
                    type: 'chat.create',
                    requestId: current.createId,
                    projectId: facts.key.projectId,
                    folderId: facts.key.folderId,
                    title: 'Set up GitHub CLI',
                    ...(defaults.mode && { mode: defaults.mode }),
                    ...choice,
                });

                if (!result.ok) {
                    if (result.requestId !== 'unsent') {
                        const saved = saveGitHubSetup(key, { createId: crypto.randomUUID() });

                        if (saved) current = { ...current, createId: saved.createId };
                    }

                    throw new Error(result.error.message || SETUP_FAILED);
                }

                const created = (result.data as { chat?: { id?: string } }).chat?.id;

                if (!created) throw new Error(SETUP_FAILED);

                const saved = saveGitHubSetup(key, { chatId: created });

                current = { ...current, chatId: saved?.chatId ?? created };
            }

            const readyId = current.chatId;

            if (!readyId) throw new Error(SETUP_FAILED);

            const sent = await root.command({
                type: 'chat.send',
                requestId: current.sendId,
                chatId: readyId,
                text: SETUP_REQUEST,
            });

            if (!sent.ok) {
                if (sent.requestId !== 'unsent') saveGitHubSetup(key, { sendId: crypto.randomUUID() });

                throw new Error(sent.error.message || SETUP_FAILED);
            }

            const visible = () => root.projectState(facts.key.projectId)?.chats.has(readyId) === true;

            if (!visible()) await when(visible, { timeout: 5000 }).catch(() => undefined);

            root.ui.forProject(facts.key.projectId).openChat(readyId);
            finishGitHubSetup(key);
        } catch (error) {
            failGitHubSetup(key, errorMessage(error, SETUP_FAILED));
        }
    };

    return (
        <Box
            className={styles.group}
            gap="md"
            align="start"
            role="group"
            aria-label="GitHub CLI setup"
            aria-busy={busy || undefined}
        >
            <Text id={statusId} variant="xs" color="secondary" role="status">
                {status}
            </Text>
            <Button
                size="sm"
                variant="bordered"
                color="secondary"
                aria-describedby={statusId}
                isDisabled={!model.choice || !project || busy}
                isPending={busy}
                onPress={start}
            >
                Ask an agent to set up GitHub CLI
            </Button>
            {!model.choice && (
                <Text variant="xs" color="secondary">
                    Turn on an available provider in Settings to start a chat
                </Text>
            )}
            {attempt?.failure && (
                <Text variant="xs" color="danger" role="alert">
                    {attempt.failure}
                </Text>
            )}
            <Button
                size="sm"
                variant="bordered"
                color="secondary"
                aria-describedby={waitId}
                isDisabled={facts.pullRequest.loading}
                onPress={() => gitFactsOf(root.transport).refresh(facts.key)}
            >
                Recheck GitHub
            </Button>
            <Text id={waitId} variant="xs" color="secondary">
                After setup, wait a few seconds before rechecking
            </Text>
        </Box>
    );
}
