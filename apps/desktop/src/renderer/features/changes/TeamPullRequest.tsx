import { Button } from '@clowdy/components/Button';
import { FormField } from '@clowdy/components/FormField';
import { Input } from '@clowdy/components/Input';
import { useModalContext } from '@clowdy/components/Modal';
import { DialogLayout, openFormDialog } from '@clowdy/components/modals';
import { Text } from '@clowdy/components/Text';
import { Textarea } from '@clowdy/components/Textarea';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { Github } from '@clowdy/icons/logo';
import { errorMessage } from '@clowdy/lib';
import { runInAction } from 'mobx';
import { useState } from 'react';

import { usePlaceTransport } from '../../daemon/usePlaceTransport';
import styles from './CreatePullRequest.module.css';
import { canCreatePullRequest, githubBaseName, pullRequestPushState } from './changesActions';
import { showGitFailure } from './GitFailureDialog';
import { gitFactsOf, placeRef } from './gitFacts';
import {
    type GitHubGate,
    gateReason,
    gitHubGateForChat,
    type TeamPullRequest as PullRequestFields,
} from './gitHubIdentityGate';
import { useActionGate, useIssuingChat } from './useChatGitHubIdentity';
import { useRemoteActions } from './useRemoteActions';

import type { Transport } from '../../daemon/transport';
import type { PlaceFacts } from './gitFacts';

/** Why the team's GitHub App cannot create a pull request of the place now, or undefined when it can. */
export function teamPullRequestBlock(facts: PlaceFacts, gate: GitHubGate | undefined): string | undefined {
    if (!gate || gate.kind === 'personal') return undefined;
    if (gate.kind === 'blocked') return gate.reason;
    if (gate.reasons.create_pull_request) return gate.reasons.create_pull_request;
    const status = facts.status.value;
    if (status?.isRepository !== true || status.head.kind !== 'branch')
        return m.desktop_workspace_check_out_a_branch_first();
    if (!githubBaseName(status.base) || !canCreatePullRequest(status))
        return m.desktop_workspace_no_commits_to_include();
    if (pullRequestPushState(status) === 'push' && gate.reasons.push) return gate.reasons.push;
    return undefined;
}

/**
 * Pushes the checked-out branch when origin lacks it, then creates the pull request with the team's GitHub App, as one request each to the backend. A refusal
 * stops there: nothing is retried, and nothing runs with this computer's GitHub account.
 */
async function createTeamPullRequest(
    transport: Transport,
    facts: PlaceFacts,
    gate: GitHubGate | undefined,
    fields: PullRequestFields
) {
    const { key } = facts;
    const place = placeRef(key);
    const status = facts.status.value;
    if (gate?.kind !== 'team' || status?.isRepository !== true || status.head.kind !== 'branch') return;
    const gitFacts = gitFactsOf(transport);
    const release = gitFacts.observe(key);
    const progress = toast.progress({
        title: m.desktop_workspace_creating_pull_request(),
        total: 1,
        initialValue: null,
        format: () => m.desktop_workspace_creating_pull_request(),
    });
    runInAction(() => {
        facts.creatingPullRequest = true;
    });
    try {
        if (pullRequestPushState(status) === 'push') {
            await transport.pushGit(key.projectId, place, { branch: status.head.name, commit: status.head.commit });
        }
        await gate.execute('create_pull_request', fields);
        toast.success({ message: m.desktop_workspace_pull_request_created() });
    } catch (error) {
        showGitFailure(
            m.desktop_git_request_create_failed({ request: 'PR' }),
            { message: errorMessage(error) },
            undefined,
            transport
        );
    } finally {
        progress.close();
        runInAction(() => {
            facts.creatingPullRequest = false;
        });
        gitFacts.refresh(key);
        release();
    }
}

function PullRequestForm({
    repository,
    head,
    base,
    onCreate,
}: {
    repository: string;
    head: string;
    base: string;
    onCreate: (fields: PullRequestFields) => void;
}) {
    const { modal } = useModalContext();
    const [title, setTitle] = useState(head);
    const [body, setBody] = useState('');
    const canSubmit = title.trim().length > 0;

    return (
        <DialogLayout
            title={m.desktop_workspace_create_pull_request()}
            description={m.desktop_git_team_pull_request({ head, base, repository })}
            onSubmit={() => {
                if (!canSubmit) return;
                modal.cancel();
                onCreate({ title: title.trim(), body, head, base });
            }}
            actions={
                <Button type="submit" color="primary" fullWidth isDisabled={!canSubmit}>
                    {m.desktop_workspace_create_pull_request()}
                </Button>
            }
        >
            <FormField layout="vertical">
                <FormField.Label>{m.desktop_workspace_title()}</FormField.Label>
                <Input
                    type="text"
                    aria-label={m.desktop_workspace_title()}
                    value={title}
                    onChange={setTitle}
                    autoSelect
                />
            </FormField>
            <FormField layout="vertical">
                <FormField.Label>{m.desktop_workspace_description()}</FormField.Label>
                <Textarea aria-label={m.desktop_workspace_description()} value={body} onChange={setBody} autoResize />
            </FormField>
        </DialogLayout>
    );
}

/** Create pull request of a chat on the team's GitHub App: a title and a description, then the backend creates it. */
export function TeamPullRequest({ facts }: { facts: PlaceFacts }) {
    const transport = usePlaceTransport();
    const remote = useRemoteActions(facts);
    const gate = useActionGate(facts);
    const { chatId, issue } = useIssuingChat();
    const currentGate = () => gitHubGateForChat(facts.key.projectId, chatId, placeRef(facts.key));
    if (!gate || gate.kind === 'personal') return null;
    const block = teamPullRequestBlock(facts, gate);
    const status = facts.status.value;
    const held = remote.busy || facts.creatingPullRequest || facts.status.loading || facts.status.stale;
    const head = status?.isRepository === true && status.head.kind === 'branch' ? status.head.name : undefined;
    const base = status?.isRepository === true ? githubBaseName(status.base) : undefined;

    return (
        <Button
            variant="bordered"
            color="secondary"
            size="sm"
            className={styles.button}
            isDisabled={block !== undefined || held}
            disabledReason={block ?? (gate.kind === 'blocked' ? gateReason(gate) : undefined)}
            isPending={facts.creatingPullRequest}
            aria-label={m.desktop_workspace_create_pull_request()}
            tooltip={m.desktop_workspace_create_the_pull_request_with_the_team_github_app()}
            tooltipPlacement="bottom"
            onPress={() => {
                if (block || held || gate.kind !== 'team' || !head || !base) return;
                openFormDialog({
                    width: 480,
                    component: (
                        <PullRequestForm
                            repository={gate.repository}
                            head={head}
                            base={base}
                            // The gate is read again when the person confirms: a grant or a choice may have changed while the dialog was open.
                            onCreate={fields =>
                                void issue(() => createTeamPullRequest(transport, facts, currentGate(), fields))
                            }
                        />
                    ),
                });
            }}
        >
            <Github size={14} aria-hidden="true" />
            <Text truncate>
                {facts.creatingPullRequest
                    ? m.desktop_workspace_creating_pr()
                    : m.desktop_workspace_create_pull_request()}
            </Text>
        </Button>
    );
}
