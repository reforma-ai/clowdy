import { GridList } from '@clowdy/components/List';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import {
    AttentionCircle,
    CircleCheck,
    Commit,
    GitFolder,
    Globe,
    Merge,
    MergeInto,
    Message,
    Terminal,
} from '@clowdy/icons/14';
import { openExternalUrl } from '@clowdy/lib/externalLink';
import { MAX_GIT_STATUS_ENTRIES, shownRunStatus } from '@clowdy/protocol';
import { observer } from 'mobx-react-lite';
import { useEffect } from 'react';

import { usePlaceTransport } from '../../daemon/usePlaceTransport';
import { useProjectState, useProjectUi, useRootStore } from '../../stores';
import { pullRequestNumber } from '../changes/forgeWords';
import { PULL_REQUEST_STATE_LABEL } from '../changes/gitSummary';
import { placeChangesOf } from '../changes/PlaceChanges';
import { openInFiles } from '../files/openInFiles';
import { serverCaption } from '../servers/serverRows';
import { useServers } from '../servers/useServers';
import { isSideChat } from '../sideChats/sideChatsStore';
import { terminalLabels } from '../terminal/terminalLabels';
import { useTerminalsStore } from '../terminal/useTerminalsStore';
import { ancestorChats, folderById, nativeAgentsByRoot, orchestratorOf } from './agentTree';
import styles from './CheckoutOverview.module.css';
import { CheckoutOverviewSection } from './CheckoutOverviewSection';
import { beginCheckoutPanelNavigation } from './checkoutPanelNavigation';
import { samePath } from './workspaceChoice';

import type { Chat, GitPullRequest, GitScope, Run } from '@clowdy/protocol';
import type { ProjectState } from '../../stores';
import type { PlaceFacts } from '../changes/gitFacts';
import type { Place } from '../sidePanel/currentPlace';
import type { CheckoutOverviewRow } from './CheckoutOverviewSection';

type Rows = CheckoutOverviewRow[];

function isCheckoutChat(project: ProjectState, chat: Chat, { folder, workspace }: Place): boolean {
    if (chat.archivedAt !== undefined || isSideChat(chat)) return false;
    if (ancestorChats(project.chats, chat.id).some(parent => parent.archivedAt !== undefined || isSideChat(parent)))
        return false;
    // Threads inherit a stored place at creation. Their sidebar parent can later move to a different checkout.
    if (!workspace) return !chat.workspace && folderById(project.project.folders, chat.folderId).id === folder.id;

    return (
        chat.workspace?.folderId === folder.id &&
        (chat.workspace.id === workspace.id || samePath(chat.workspace.path, workspace.path))
    );
}

function runDetail(run: Run | undefined, delegated: boolean): Pick<CheckoutOverviewRow, 'detail' | 'tone'> | undefined {
    if (!run) return undefined;
    switch (shownRunStatus(run)) {
        case 'waiting_user':
            return { detail: m.desktop_conversation_waiting_for_you(), tone: 'accent' };
        case 'blocked':
            return delegated ? undefined : { detail: m.desktop_conversation_blocked(), tone: 'warning' };
        case 'failed':
            return delegated ? undefined : { detail: m.desktop_status_failed(), tone: 'danger' };
        case 'interrupted':
            return delegated ? undefined : { detail: m.desktop_status_interrupted(), tone: 'warning' };
        case 'running':
            return { detail: m.desktop_connections_agent_working(), tone: 'success' };
        case 'waiting_background':
            return { detail: m.desktop_conversation_waiting_for_background_work(), tone: 'success' };
        case 'queued':
            return { detail: m.desktop_status_queued() };
        default:
            return undefined;
    }
}

function checkoutChatRows(
    project: ProjectState,
    place: Place,
    ui: ReturnType<typeof useProjectUi>,
    completions: boolean,
    attention: Rows,
    active: Rows
): Rows {
    const chats = [...project.chats.values()]
        .filter(chat => isCheckoutChat(project, chat, place))
        .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
    const native = nativeAgentsByRoot(project.runs.values());
    const recent: Rows = [];
    for (const chat of chats) {
        const run = orchestratorOf(chat, project.runs);
        const row = {
            id: `chat:${chat.id}`,
            title: chat.title,
            icon: <Message aria-hidden="true" />,
            onAction: () => ui.openChat(chat.id),
        };
        // A thread's outcome goes to its parent. Only requests for input need the user's attention.
        const thread = chat.parentChatId !== undefined;
        const detail = runDetail(run, thread);
        if (detail && detail.tone !== 'success' && detail.tone !== undefined) attention.push({ ...row, ...detail });
        else if (!thread && ui.hasUnreadChatCompletion(chat, run, completions)) {
            attention.push({ ...row, detail: m.desktop_settings_activity_unread_reply(), tone: 'warning' });
        } else if (detail) active.push({ ...row, ...detail });
        else if (chat.workPending) {
            active.push({ ...row, detail: m.desktop_connections_agent_working(), tone: 'success' });
        } else if (recent.length < 3) recent.push(row);

        // Native runs share their orchestrator's engine session and its working directory.
        if (!run) continue;
        for (const child of native.get(run.id) ?? []) {
            if (child.archivedAt !== undefined) continue;
            const childDetail = runDetail(child, true);
            if (!childDetail) continue;
            const rows = childDetail.tone === undefined || childDetail.tone === 'success' ? active : attention;
            rows.push({
                id: `run:${child.id}`,
                title: child.name,
                icon: <Message aria-hidden="true" />,
                ...childDetail,
                onAction: () => ui.openRun(child.id),
            });
        }
    }
    return recent;
}

function pullRequestDetail(pr: GitPullRequest): Pick<CheckoutOverviewRow, 'detail' | 'tone'> {
    if (pr.state === 'merged' || pr.state === 'closed') return { detail: PULL_REQUEST_STATE_LABEL[pr.state] };
    if (pr.checks.state === 'failing') return { detail: m.desktop_checkout_checks_failed(), tone: 'danger' };
    if (pr.reviewDecision === 'changes_requested')
        return { detail: m.desktop_checkout_changes_requested(), tone: 'warning' };
    if (pr.mergeability === 'conflicts') return { detail: m.desktop_workspace_conflicts(), tone: 'warning' };
    if (pr.state === 'draft') return { detail: PULL_REQUEST_STATE_LABEL.draft };
    if (pr.reviewDecision === 'review_required') return { detail: m.desktop_checkout_awaiting_review() };
    if (pr.checks.state === 'pending') return { detail: m.desktop_checkout_checks_running() };
    if (pr.mergeability === 'blocked') return { detail: m.desktop_conversation_blocked() };
    if (pr.checks.state === 'passing') return { detail: m.desktop_checkout_checks_passed(), tone: 'success' };
    return { detail: PULL_REQUEST_STATE_LABEL.open };
}

type Comparison = { name: string; ahead: number; behind: number };

function comparisonDetail({ name, ahead, behind }: Comparison): string {
    if (ahead > 0 && behind > 0) return m.desktop_checkout_ahead_and_behind({ name, ahead, behind });
    if (ahead > 0) return m.desktop_checkout_ahead({ name, count: ahead });
    return m.desktop_checkout_behind({ name, count: behind });
}

function checkoutGitRows(
    facts: PlaceFacts | undefined,
    openChanges: ((scope: GitScope) => void) | undefined,
    attention: Rows
): Rows {
    if (!facts) return [];
    const { status, pullRequest } = facts;
    if (status.stale)
        return [
            {
                id: 'git-status',
                title: m.desktop_checkout_git_status_unavailable(),
                icon: <GitFolder aria-hidden="true" />,
            },
        ];
    const git = status.value;
    if (!git)
        return [
            {
                id: 'git-status',
                title: m.desktop_checkout_reading_git_status(),
                icon: <GitFolder aria-hidden="true" />,
            },
        ];
    if (!git.isRepository) return [];

    if (git.merging || git.rebasing) {
        const conflicts = (git.merging?.conflicts ?? 0) > 0;
        attention.push({
            id: 'git-operation',
            title: conflicts
                ? m.desktop_git_stage_merge_conflicts()
                : git.rebasing
                  ? m.desktop_git_stage_rebase_paused()
                  : m.desktop_workspace_merge_in_progress_text(),
            icon: <Merge aria-hidden="true" />,
            tone: conflicts ? 'danger' : 'warning',
            onAction: openChanges && (() => openChanges('uncommitted')),
        });
    }

    const rows: Rows = [];
    const count = git.entries.length;
    if (count > 0)
        rows.push({
            id: 'git-worktree',
            title: m.desktop_git_stage_uncommitted({
                count,
                suffix: git.truncated || count >= MAX_GIT_STATUS_ENTRIES ? '+' : '',
            }),
            icon: <GitFolder aria-hidden="true" />,
            onAction: openChanges && (() => openChanges('uncommitted')),
        });

    if (git.base.state === 'ready' && (git.base.ahead > 0 || git.base.behind > 0)) {
        rows.push({
            id: 'git-base',
            title: m.desktop_checkout_comparison_branch(),
            detail: comparisonDetail(git.base),
            icon: <Commit aria-hidden="true" />,
            onAction: openChanges && (() => openChanges('branch')),
        });
    }
    const upstream = git.upstream;
    if (upstream && (upstream.gone || upstream.ahead > 0 || upstream.behind > 0)) {
        rows.push({
            id: 'git-upstream',
            title: m.desktop_checkout_tracking_branch(),
            detail: upstream.gone
                ? m.desktop_checkout_tracking_branch_gone({ name: upstream.name })
                : comparisonDetail(upstream),
            icon: <Commit aria-hidden="true" />,
            onAction: openChanges && (() => openChanges('all')),
        });
    }

    const pr = facts.pr;
    if (git.head.kind === 'branch' && pr?.head === git.head.name) {
        const detail = pullRequest.stale
            ? { detail: m.desktop_git_request_last_known_status() }
            : pullRequestDetail(pr);
        const group = detail.tone === 'danger' || detail.tone === 'warning' ? attention : rows;
        group.push({
            id: 'git-pull-request',
            title: pr.title
                ? m.desktop_checkout_pull_request_title({
                      number: pullRequestNumber(pr.number, facts.provider),
                      title: pr.title,
                  })
                : pullRequestNumber(pr.number, facts.provider),
            icon: <MergeInto aria-hidden="true" />,
            ...detail,
            onAction: () => openExternalUrl(pr.url, { features: 'noopener' }),
        });
    } else if (
        git.head.kind === 'branch' &&
        (pullRequest.stale ||
            facts.access === 'grant_required' ||
            facts.access === 'no_gh' ||
            facts.access === 'not_signed_in')
    ) {
        rows.push({
            id: 'git-pull-request',
            title: m.desktop_git_requests_read_failed({ request: facts.provider === 'gitlab' ? 'MR' : 'PR' }),
            icon: <MergeInto aria-hidden="true" />,
            onAction: openChanges && (() => openChanges('all')),
        });
    }

    if (!count && !git.merging && !git.rebasing && !rows.length) {
        rows.push({
            id: 'git-clean',
            title:
                git.head.kind === 'unborn'
                    ? m.desktop_workspace_no_commits_yet_text()
                    : m.desktop_workspace_no_local_changes_text(),
            icon: <CircleCheck aria-hidden="true" />,
        });
    }
    return rows;
}

/** The live work of one ready checkout, read from the same device as its tools. */
export const CheckoutOverviewSummary = observer(function CheckoutOverviewSummary({
    place,
    facts,
}: {
    place: Place;
    facts?: PlaceFacts;
}) {
    const project = useProjectState();
    const root = useRootStore();
    const ui = useProjectUi();
    const transport = usePlaceTransport();
    const daemonId = root.daemonIdForTransport(transport);
    const terminals = useTerminalsStore();
    const hasTerminal = root.ui.hasPanelTab('terminal');
    useEffect(
        () => (hasTerminal ? terminals.observeProject(project.id) : undefined),
        [hasTerminal, project.id, terminals]
    );
    const { actions, servers } = useServers(project.id, place);

    const attention: Rows = [];
    const active: Rows = [];
    const recent = checkoutChatRows(
        project,
        place,
        ui,
        root.activity.chatCompletionsForDaemon(daemonId),
        attention,
        active
    );

    const openChanges =
        root.ui.hasPanelTab('changes') && facts
            ? (scope: GitScope) => {
                  ui.beginSidePanelNavigation();
                  ui.setSidePanelPlace(place, daemonId);
                  placeChangesOf(transport, facts).setScope(scope);
                  ui.openSidePanelTab('changes');
              }
            : undefined;
    const changes = checkoutGitRows(facts, openChanges, attention);

    const shownServerTerminals = new Set<string>();
    if (!servers?.stale) {
        for (const row of servers?.rows ?? []) {
            const { server } = row;
            if (server.kind === 'link') continue;
            const error = server.status === 'failed' || server.status === 'invalid' || server.status === 'external';
            const running = row.pending || server.status === 'running' || server.status === 'starting';
            if (!error && !running) continue;

            if (server.terminalId) shownServerTerminals.add(server.terminalId);
            const open = row.canOpen && !actions.whyNotOpen(server);
            const output = hasTerminal && row.canShowOutput;
            (error ? attention : active).push({
                id: `server:${row.key}`,
                title: server.name,
                detail: serverCaption(row),
                icon: <Globe aria-hidden="true" />,
                tone: error ? (server.status === 'external' ? 'warning' : 'danger') : 'success',
                onAction: open
                    ? () => {
                          ui.beginSidePanelNavigation();
                          ui.setSidePanelPlace(place, daemonId);
                          void actions.open(server, 'new-tab');
                      }
                    : output
                      ? () => void actions.showOutput(server)
                      : undefined,
            });
        }
        for (const problem of servers?.problems ?? []) {
            attention.push({
                id: `server-file:${problem.file}`,
                title: m.desktop_connections_read_server_file({ file: problem.file }),
                detail: problem.problem,
                icon: <AttentionCircle aria-hidden="true" />,
                tone: 'warning',
                onAction: root.ui.hasPanelTab('files')
                    ? async () => {
                          const isCurrent = beginCheckoutPanelNavigation(root, ui, project.id);
                          const opened = await openInFiles(root, project.id, place, problem.file, {
                              isCurrent,
                              transport,
                          });
                          if (!opened && isCurrent())
                              toast.error({ message: m.desktop_conversation_couldn_t_open_the_file() });
                      }
                    : undefined,
            });
        }
    }

    if (hasTerminal) {
        const sessions = terminals.sessionsOf(project.id, place.folder.id, place.workspace?.id);
        const labels = terminalLabels(sessions.map(session => session.info));
        for (const [index, session] of sessions.entries()) {
            if (shownServerTerminals.has(session.id) || !session.isBusy) continue;
            active.push({
                id: `terminal:${session.id}`,
                title: labels[index]!,
                detail: m.desktop_conversation_running_command(),
                icon: <Terminal aria-hidden="true" />,
                tone: 'success',
                onAction: () => {
                    ui.beginSidePanelNavigation();
                    terminals.select(session);
                    ui.setSidePanelPlace(place, daemonId);
                    ui.openSidePanelTab('terminal');
                },
            });
        }
    }

    attention.sort((a, b) => Number(b.tone === 'accent') - Number(a.tone === 'accent'));
    const recentRows = attention.length || active.length ? [] : recent;
    if (!attention.length && !active.length && !recentRows.length && !changes.length) return null;

    return (
        <GridList aria-label={m.desktop_workspace_activity()} size="sm" className={styles.summary}>
            {attention.length > 0 && (
                <CheckoutOverviewSection title={m.desktop_checkout_needs_attention()} rows={attention} />
            )}
            {active.length > 0 && (
                <CheckoutOverviewSection title={m.desktop_conversation_in_progress()} rows={active} />
            )}
            {recentRows.length > 0 && (
                <CheckoutOverviewSection title={m.desktop_workspace_recent_chats()} rows={recentRows} />
            )}
            {changes.length > 0 && <CheckoutOverviewSection title={m.desktop_checkout_changes()} rows={changes} />}
        </GridList>
    );
});
