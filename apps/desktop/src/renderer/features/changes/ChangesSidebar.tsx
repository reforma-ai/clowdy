import { Button } from '@clowdy/components/Button';
import { CopyButton } from '@clowdy/components/CopyButton';
import { Panel, PanelHeader } from '@clowdy/components/Panel';
import { Scrollable } from '@clowdy/components/Scrollable';
import { Text } from '@clowdy/components/Text';
import { Globe, Version } from '@clowdy/icons/14';
import { Github, Gitlab } from '@clowdy/icons/logo';
import { observer } from 'mobx-react-lite';
import { useCallback, useEffect, useRef, useState } from 'react';

import { useWorkspaceTransport } from '../../daemon/useWorkspaceTransport';
import { useGitHubRepositoryAccess } from '../../shared/GitHubRepositoryAccess';
import { useRootStore } from '../../stores';
import { openEffects, useFolderGit } from '../openWith';
import { repositoryLink } from '../openWith/openTarget';
import { type ChatWorkspaceScope, useChatWorkspace } from '../sidePanel/workspaceTarget';
import { openWorkspaceRemoval } from '../worktrees/WorkspaceRemoval';
import { BranchPicker } from './BranchPicker';
import { BranchPullRequestList, pullRequestRows } from './BranchPullRequestList';
import { BranchStashEntry } from './BranchStash';
import { branchPullRequestsOf, useBranchPullRequests } from './branchPullRequests';
import styles from './ChangesSidebar.module.css';
import viewStyles from './ChangesView.module.css';
import { CommitBox } from './CommitBox';
import { ComparisonBasePicker } from './ComparisonBasePicker';
import { CreatePullRequest } from './CreatePullRequest';
import { changeComparisonBase } from './changeComparisonBase';
import { createRepositoryButton, githubBaseName, trackingOf } from './changesActions';
import { GitHubAccessCard } from './GitHubAccessCard';
import { GitHubGateNote } from './GitHubGateNote';
import { GitHubIdentityPicker } from './GitHubIdentityPicker';
import { GitHubSetup } from './GitHubSetup';
import { GitLabSetup } from './GitLabSetup';
import { gitFactsOf, placeRef } from './gitFacts';
import { gitHubLookupBlock } from './gitHubIdentityGate';
import { TEAM_PR_STATUS, TEAM_UPSTREAM } from './gitHubIdentityRules';
import { accessHint } from './gitSummary';
import { RemoteMenu } from './RemoteMenu';
import { RoutedTeamGitControls } from './RoutedTeamGitControls';
import { TeamPullRequest } from './TeamPullRequest';
import { useActionGate } from './useChatGitHubIdentity';

import type { GitStatus } from '@clowdy/protocol';
import type { ReactNode } from 'react';
import type { Place } from '../sidePanel/currentPlace';
import type { GitHubIdentity } from './gitHubIdentity';
import type { PlaceChanges } from './PlaceChanges';

/** How the checked-out head is named: the branch, or the commit a detached head is at. Nothing until the status has been read, and for a folder that is no repository. */
export function headName(status: GitStatus | undefined): string | undefined {
    if (status?.isRepository !== true) return undefined;

    const { head } = status;

    return head.kind === 'detached' ? `Detached at ${head.commit.slice(0, 7)}` : head.name;
}

/**
 * The sidebar of the tab, at the right of the diffs: the checked-out branch, sync and comparison actions, the pull request, the stash of the current branch when it has one, and the commit box. The facts at the top open the menu
 * of Fetch, Pull and Push or Publish (`RemoteMenu`), and the pull request as the shared chip, or, while there is none, Create PR (`CreatePullRequest`), which creates a described pull request
 * once the branch is on origin. `toggle` is the button that hides the sidebar, at the end of its header.
 */
type ChangesSidebarProps = {
    model: PlaceChanges;
    place: Place;
    projectId: string;
    toggle: ReactNode;
    gitHubIdentity?: GitHubIdentity;
    workspace?: ChatWorkspaceScope;
};

export function ChangesSidebar(props: ChangesSidebarProps) {
    const context = useChatWorkspace();
    const workspace = props.workspace ?? context;
    if (workspace === null) return <Text>Workspace unavailable</Text>;
    return workspace ? (
        <WorkspaceSidebarActions {...props} workspace={workspace} />
    ) : (
        <NativeChangesSidebar {...props} />
    );
}

const WorkspaceSidebarActions = observer(function WorkspaceSidebarActions({
    model,
    place,
    toggle,
    workspace,
}: ChangesSidebarProps & { workspace: ChatWorkspaceScope }) {
    const transport = useWorkspaceTransport(workspace);
    const [baseAnchor, setBaseAnchor] = useState<Element | null>(null);
    const refresh = useCallback(() => {
        if (workspace.isAvailable()) gitFactsOf(transport).refresh(model.facts.key);
    }, [workspace, transport, model]);
    const status = model.facts.status.value;
    const branch = status?.isRepository && status.head.kind === 'branch' ? status.head.name : undefined;
    return (
        <Panel side="right" className={styles.sidebar} aria-label="Changes sidebar">
            <PanelHeader className={viewStyles.pickerHeader}>
                <BranchPicker workspace={workspace} facts={model.facts} label={headName(status) ?? 'Changes'} />
                <PanelHeader.Actions>{toggle}</PanelHeader.Actions>
            </PanelHeader>
            <Scrollable className={styles.body} contentClass={styles.bodyContent}>
                <Text variant="xs" color="secondary">
                    Machine {workspace.target.machineId}, worktree {place.workspace?.path ?? place.folder.path}
                </Text>
                {status?.isRepository && status.origin && (
                    <RoutedTeamGitControls
                        workspace={workspace}
                        refresh={refresh}
                        head={branch}
                        base={githubBaseName(status.base)}
                    />
                )}
                {workspace.target.place.workspace &&
                    workspace.target.operations?.includes('chat-worktree-comparison-base') &&
                    workspace.target.operations.includes('chat-git-branches') && (
                        <>
                            <Button
                                variant="filling"
                                color="secondary"
                                size="sm"
                                isDisabled={model.facts.changingBase || model.facts.switching}
                                onPress={event => setBaseAnchor(event.target)}
                            >
                                Change comparison base
                            </Button>
                            {baseAnchor && (
                                <ComparisonBasePicker
                                    workspace={workspace}
                                    facts={model.facts}
                                    selected={model.base && 'name' in model.base ? model.base.name : undefined}
                                    anchor={baseAnchor}
                                    onClose={() => setBaseAnchor(null)}
                                    onPick={base => {
                                        setBaseAnchor(null);
                                        void changeComparisonBase(transport, model.facts, base);
                                    }}
                                />
                            )}
                        </>
                    )}
                {branch && <BranchStashEntry workspace={workspace} facts={model.facts} branch={branch} />}
                {place.workspace && workspace.target.operations?.includes('chat-worktree-removal-preview') && (
                    <Button variant="filling" color="danger" size="sm" onPress={() => openWorkspaceRemoval(workspace)}>
                        Remove worktree…
                    </Button>
                )}
                <CommitBox workspace={workspace} model={model} place={place} />
            </Scrollable>
        </Panel>
    );
});

const NativeChangesSidebar = observer(function NativeChangesSidebar({
    model,
    place,
    projectId,
    toggle,
    gitHubIdentity,
}: ChangesSidebarProps) {
    const { facts } = model;
    const git = useFolderGit(projectId, place.folder.id, place.workspace);
    const { transport } = useRootStore();
    const histories = branchPullRequestsOf(transport);
    const status = facts.status.value;
    const currentBranch =
        !git?.gone && status?.isRepository === true && status.head.kind === 'branch' ? status.head.name : undefined;
    const historyBranch =
        currentBranch ??
        (git?.gone && place.workspace ? histories.workspaceHistoryBranch(projectId, place.workspace, git) : undefined);
    const branch = git?.gone ? historyBranch : headName(status);
    const branchName = git?.gone
        ? historyBranch
        : status?.isRepository === true && status.head.kind !== 'detached'
          ? status.head.name
          : undefined;
    const canPickBranch =
        !git?.gone && branch !== undefined && status?.isRepository === true && status.head.kind !== 'unborn';
    const workspaceId = place.workspace?.id;
    useEffect(() => {
        if (workspaceId && git && !git.gone) {
            histories.rememberWorkspaceBranch(projectId, workspaceId, git.detached ? null : (git.branch ?? null));
        }
    }, [histories, projectId, workspaceId, git]);
    // The open chat's own identity governs its actions; the reads shared by the folder's chats ask `gh` only when every chat there is local or on this
    // computer's own account (`gitHubGateOf`).
    const chatGate = useActionGate(facts);
    const gate = chatGate?.kind === 'personal' ? undefined : chatGate;
    const folderGate = gitHubLookupBlock(projectId, place.folder.id);
    const lookupsOff = folderGate !== undefined;
    const history = useBranchPullRequests(
        historyBranch && !lookupsOff ? { projectId, folderId: place.folder.id, branch: historyBranch } : undefined
    );
    const untracked =
        status?.isRepository === true &&
        status.head.kind === 'branch' &&
        ['none', 'gone'].includes(trackingOf(status).kind);
    const note = gate?.kind === 'blocked' && !gitHubIdentity ? gate : !gate ? folderGate : undefined;
    const pr = currentBranch && facts.pr?.head === currentBranch ? facts.pr : undefined;
    const repo = facts.repo;
    const prStale = facts.pullRequest.stale;
    // The open PR can be discovered before the separately cached history catches up.
    useEffect(() => {
        if (history && repo && pr && !prStale) history.noteCurrent(repo, pr);
    }, [history, repo, pr, prStale]);
    const rows = pullRequestRows(history?.pullRequests ?? [], history?.stale ?? false, pr, facts.pullRequest.stale);
    const hasOpen = rows.some(row => row.state === 'open' || row.state === 'draft');
    // A repository on a GitLab host (GitLab.com, or a self-managed host the user added) has merge requests, read through `glab`: the daemon says so, whatever the host's name.
    const gitlab =
        facts.provider === 'gitlab' || history?.value?.provider === 'gitlab' ? ('gitlab' as const) : undefined;
    const hint = accessHint(facts.access, facts.repo, gitlab);
    // A folder that is no repository gets the sync button too, in its state that makes one.
    const offersRepository = !git?.gone && createRepositoryButton(status, workspaceId, false) !== undefined;
    const repository = repositoryLink(git);
    const host = repository && new URL(repository).hostname;
    const provider = gitlab
        ? 'GitLab'
        : host === 'github.com'
          ? 'GitHub'
          : host === 'gitlab.com'
            ? 'GitLab'
            : undefined;
    const refreshAccess = useCallback(() => gitFactsOf(transport).refresh(facts.key), [transport, facts.key]);
    const github = useGitHubRepositoryAccess({
        transport,
        projectId,
        place: placeRef(facts.key),
        onAccessChanged: refreshAccess,
        enabled: provider === 'GitHub' && !git?.gone && !gate && !lookupsOff,
    });

    const priorRead = useRef({ history, generation: facts.generation });
    // Git writes and run completion refresh these facts, including a PR created outside Clowdy.
    useEffect(() => {
        const before = priorRead.current;
        priorRead.current = { history, generation: facts.generation };
        if (history && before.history === history && before.generation !== facts.generation) void history.refresh(true);
    }, [history, facts.generation]);

    return (
        <Panel side="right" className={styles.sidebar} aria-label="Changes sidebar">
            <PanelHeader className={canPickBranch ? viewStyles.pickerHeader : undefined}>
                <div className={styles.branchControls}>
                    {canPickBranch ? (
                        <BranchPicker facts={facts} label={branch} />
                    ) : (
                        <span className={styles.branch}>
                            <Version aria-hidden="true" className={styles.branchIcon} />
                            <Text weight="medium" truncate title={branch}>
                                {branch ?? 'Changes'}
                            </Text>
                        </span>
                    )}
                    {branchName !== undefined && (
                        <CopyButton
                            className={styles.copy}
                            value={branchName}
                            size="xs"
                            variant="filling"
                            color="secondary"
                            aria-label="Copy branch name"
                            tooltip="Copy branch name"
                            tooltipPlacement="bottom"
                        />
                    )}
                </div>
                <PanelHeader.Actions>
                    {repository && (
                        <PanelHeader.Button
                            aria-label={provider ? `Open the repository on ${provider}` : 'Open repository in browser'}
                            tooltip={provider ? `Open on ${provider}` : 'Open repository in browser'}
                            tooltipPlacement="bottom"
                            onPress={() => openEffects.openUrl(repository)}
                        >
                            {provider === 'GitHub' ? (
                                <Github size={14} />
                            ) : provider === 'GitLab' ? (
                                <Gitlab size={14} />
                            ) : (
                                <Globe size={14} />
                            )}
                        </PanelHeader.Button>
                    )}
                    {toggle}
                </PanelHeader.Actions>
            </PanelHeader>

            <Scrollable className={styles.body} contentClass={styles.bodyContent}>
                {(rows.length > 0 || hint || status?.isRepository === true || offersRepository) && (
                    <div className={styles.facts}>
                        {!git?.gone && gitHubIdentity && gitHubIdentity.applies !== false && (
                            <GitHubIdentityPicker identity={gitHubIdentity} />
                        )}
                        {!git?.gone && (
                            <RemoteMenu
                                facts={facts}
                                checkoutBranch={git?.checkoutBranch}
                                folderPath={place.folder.path}
                                model={model}
                                github={provider === 'GitHub' ? github : undefined}
                            />
                        )}
                        {!git?.gone &&
                            !offersRepository &&
                            !pr &&
                            !hasOpen &&
                            (gate ? <TeamPullRequest facts={facts} /> : <CreatePullRequest facts={facts} />)}
                        <BranchPullRequestList key={historyBranch} rows={rows} provider={gitlab} />
                        {!git?.gone && note && <GitHubGateNote gate={note} />}
                        {!git?.gone && gate?.kind === 'team' && (
                            <Text variant="xs" color="secondary" role="note">
                                {untracked ? `${TEAM_PR_STATUS}. ${TEAM_UPSTREAM}.` : TEAM_PR_STATUS}
                            </Text>
                        )}
                        {!git?.gone && provider === 'GitHub' && !gate && !lookupsOff && (
                            <GitHubAccessCard facts={facts} controller={github}>
                                {(facts.access === 'no_gh' || facts.access === 'not_signed_in') && (
                                    <GitHubSetup facts={facts} />
                                )}
                            </GitHubAccessCard>
                        )}
                        {!git?.gone && gitlab && (facts.access === 'no_gh' || facts.access === 'not_signed_in') && (
                            <GitLabSetup facts={facts} />
                        )}
                    </div>
                )}

                {!git?.gone && currentBranch !== undefined && <BranchStashEntry facts={facts} branch={currentBranch} />}

                {!git?.gone && <CommitBox model={model} place={place} />}
            </Scrollable>
        </Panel>
    );
});
