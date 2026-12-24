import { Button } from '@clowdy/components/Button';
import { CopyButton } from '@clowdy/components/CopyButton';
import { Popover, PopoverTrigger } from '@clowdy/components/Popover';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { ChevronDown } from '@clowdy/icons/8';
import { AttentionCircle, Globe, MergeBase } from '@clowdy/icons/14';
import { Github, Gitlab } from '@clowdy/icons/logo';
import { observer } from 'mobx-react-lite';
import { useCallback, useId, useState } from 'react';

import { usePlaceTransport } from '../../daemon/usePlaceTransport';
import { useGitHubRepositoryAccess } from '../../shared/GitHubRepositoryAccess';
import { useRootStore } from '../../stores';
import { openEffects } from '../openWith';
import { BranchPicker } from './BranchPicker';
import branchStyles from './BranchPicker.module.css';
import { comparisonBaseLabel } from './baseName';
import { ComparisonBaseContent } from './ComparisonBasePicker';
import { changeComparisonBase } from './changeComparisonBase';
import { createRepositoryButton } from './changesActions';
import { changesSummary } from './changesStage';
import { comparisonRelation } from './comparisonRelation';
import { resolveRemoteRepository } from './forgeWords';
import { gitFactsOf, placeRef } from './gitFacts';
import { RemoteMenu } from './RemoteMenu';
import styles from './SourceControlStatus.module.css';

import type { GitStatus } from '@clowdy/protocol';
import type { useFolderGit } from '../openWith';
import type { Place } from '../sidePanel/currentPlace';
import type { PlaceFacts } from './gitFacts';

/** How the checked-out head is named: the branch, or the commit a detached head is at. Nothing until the status has been read, and for a folder that is no repository. */
export function headName(status: GitStatus | undefined): string | undefined {
    if (status?.isRepository !== true) return undefined;

    const { head } = status;

    return head.kind === 'detached' ? `Detached at ${head.commit.slice(0, 7)}` : head.name;
}

const ComparisonBaseControl = observer(function ComparisonBaseControl({
    facts,
    current,
    compact,
}: {
    facts: PlaceFacts;
    current: string;
    compact?: boolean;
}) {
    const root = useRootStore();
    const [isOpen, setIsOpen] = useState(false);
    const descriptionId = useId();

    const base = facts.base;
    const selectedBase = base && 'name' in base ? base.name : undefined;
    const baseLabel = comparisonBaseLabel(base, facts.status.loading);
    const label = `${m.desktop_workspace_comparison_base()}: ${baseLabel}`;
    const ahead = base?.state === 'ready' ? base.ahead : 0;
    const behind = base?.state === 'ready' ? base.behind : 0;
    const relation =
        comparisonRelation(ahead, behind) ??
        (base?.state === 'ready' && !facts.status.stale
            ? m.desktop_workspace_comparison_relation_up_to_date()
            : undefined);
    const comparison = !compact && relation !== undefined ? `${current} ${relation} ${baseLabel}` : undefined;

    return (
        <div className={styles.baseControl}>
            {!compact && relation && (
                <Text color="secondary" truncate className={styles.baseRelation}>
                    {relation}
                </Text>
            )}
            <PopoverTrigger isOpen={isOpen} onOpenChange={setIsOpen}>
                <Button
                    variant={compact ? 'filling' : 'inline'}
                    color="secondary"
                    size={compact ? 'xs' : 'unset'}
                    iconOnly={compact}
                    truncate
                    className={branchStyles.trigger}
                    contentClassName={branchStyles.content}
                    isPending={facts.changingBase}
                    isDisabled={facts.switching || facts.creatingPullRequest}
                    disabledReason={comparison && `${comparison}. ${m.desktop_git_checkout_busy()}`}
                    spinnerPlacement="start"
                    aria-label={label}
                    aria-describedby={comparison === undefined ? undefined : descriptionId}
                    tooltip={comparison ?? label}
                    tooltipPlacement="bottom"
                    tooltipDisabled={isOpen}
                >
                    {compact ? (
                        <MergeBase aria-hidden="true" />
                    ) : (
                        <>
                            <Text weight="medium" truncate className={branchStyles.label}>
                                {baseLabel}
                            </Text>
                            <ChevronDown size={8} aria-hidden="true" className={branchStyles.chevron} />
                        </>
                    )}
                </Button>
                <Popover
                    placement="bottom start"
                    width={288}
                    spacing="xs"
                    aria-label={m.desktop_workspace_comparison_base()}
                >
                    <ComparisonBaseContent
                        facts={facts}
                        selected={selectedBase}
                        onPick={nextBase => {
                            setIsOpen(false);
                            void changeComparisonBase(root, facts, nextBase);
                        }}
                    />
                </Popover>
            </PopoverTrigger>
            {comparison !== undefined && (
                <span id={descriptionId} hidden>
                    {comparison}
                </span>
            )}
        </div>
    );
});

/** The same repository target and access controller are used by Sync and the setup card in Changes. */
export function useSourceControlRepository(
    projectId: string,
    place: Place,
    facts: PlaceFacts | undefined,
    git: ReturnType<typeof useFolderGit>,
    gitlab?: 'gitlab'
) {
    const transport = usePlaceTransport();
    const remote = resolveRemoteRepository(git, gitlab);
    const key = facts?.key;
    const refreshAccess = useCallback(() => {
        if (key) gitFactsOf(transport).refresh(key);
    }, [transport, key]);
    const github = useGitHubRepositoryAccess({
        transport,
        projectId,
        place: placeRef({ projectId, folderId: place.folder.id, workspaceId: place.workspace?.id }),
        onAccessChanged: refreshAccess,
        enabled: key !== undefined && remote?.provider === 'GitHub' && !git?.gone,
    });
    return { remote, github };
}

/** Branch, comparison, Sync, and any warning for a single checkout. */
export const SourceControlStatus = observer(function SourceControlStatus({
    facts,
    place,
    git,
    controls,
    archivedBranch,
    pickerKey,
    onProblemPress,
    showPullRequestActions,
}: {
    facts: PlaceFacts;
    place: Place;
    git: ReturnType<typeof useFolderGit>;
    controls: ReturnType<typeof useSourceControlRepository>;
    archivedBranch?: string;
    pickerKey?: string;
    onProblemPress?: () => void;
    showPullRequestActions?: boolean;
}) {
    const status = facts.status.value;
    const branch = git?.gone ? archivedBranch : headName(status);
    const branchName = git?.gone
        ? archivedBranch
        : status?.isRepository === true && status.head.kind !== 'detached'
          ? status.head.name
          : undefined;
    const canPickBranch =
        !git?.gone && branch !== undefined && status?.isRepository === true && status.head.kind !== 'unborn';
    const repository = controls.remote?.url;
    const provider = controls.remote?.provider;
    const hasSync =
        !git?.gone &&
        (status?.isRepository === true || createRepositoryButton(status, place.workspace?.id, false) !== undefined);
    const summary = !git?.gone ? changesSummary(status, facts.pr) : undefined;
    const problem = summary?.stage === 'problem' ? summary.stageLine : undefined;

    if (branch === undefined && !hasSync) return null;

    return (
        <div className={styles.status}>
            {branch !== undefined && (
                <div className={styles.branchRows} key={`branch:${pickerKey}`}>
                    {canPickBranch ? (
                        <BranchPicker
                            facts={facts}
                            label={branch}
                            repository={repository ? { url: repository, provider } : undefined}
                        />
                    ) : (
                        <div className={styles.fallbackBranchRow}>
                            <Text variant="sm" weight="medium" truncate title={branch} className={styles.branchName}>
                                {branch}
                            </Text>
                            {branchName !== undefined && (
                                <CopyButton
                                    value={branchName}
                                    size="xs"
                                    variant="filling"
                                    color="secondary"
                                    aria-label={m.desktop_workspace_copy_branch_name()}
                                    tooltip={m.desktop_workspace_copy_branch_name()}
                                    tooltipPlacement="bottom"
                                />
                            )}
                            {repository && (
                                <Button
                                    size="xs"
                                    variant="filling"
                                    color="secondary"
                                    iconOnly
                                    aria-label={
                                        provider
                                            ? m.desktop_git_open_repository_provider({ provider })
                                            : m.desktop_connections_open_repository_in_browser()
                                    }
                                    tooltip={
                                        provider
                                            ? m.desktop_git_open_on_provider({ provider })
                                            : m.desktop_connections_open_repository_in_browser()
                                    }
                                    tooltipPlacement="bottom"
                                    onPress={() => openEffects.openUrl(repository)}
                                >
                                    {provider === 'GitHub' ? (
                                        <Github size={14} aria-hidden="true" />
                                    ) : provider === 'GitLab' ? (
                                        <Gitlab size={14} aria-hidden="true" />
                                    ) : (
                                        <Globe size={14} aria-hidden="true" />
                                    )}
                                </Button>
                            )}
                        </div>
                    )}
                    {canPickBranch && status.atDefaultBase && (
                        <ComparisonBaseControl facts={facts} current={branch} compact />
                    )}
                </div>
            )}
            {canPickBranch && !status.atDefaultBase && (
                <ComparisonBaseControl facts={facts} current={branch} key={`base:${pickerKey}`} />
            )}
            {hasSync && (
                <div className={styles.sync}>
                    <RemoteMenu
                        facts={facts}
                        checkoutBranch={git?.checkoutBranch}
                        protectedBranch={place.folder.settings?.baseBranch}
                        folderPath={place.folder.path}
                        github={provider === 'GitHub' ? controls.github : undefined}
                        showPullRequestActions={showPullRequestActions}
                    />
                    {problem &&
                        (onProblemPress ? (
                            <Button
                                variant="inline"
                                color="warning"
                                size="unset"
                                className={styles.warningLink}
                                contentClassName={styles.warning}
                                onPress={onProblemPress}
                            >
                                <AttentionCircle aria-hidden="true" />
                                {problem}
                            </Button>
                        ) : (
                            <Text variant="xs" color="warning" className={styles.warning} aria-live="polite">
                                <AttentionCircle aria-hidden="true" />
                                {problem}
                            </Text>
                        ))}
                </div>
            )}
        </div>
    );
});
