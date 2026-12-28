import { Alert, AlertDescription, AlertIcon } from '@clowdy/components/Alert';
import { Box } from '@clowdy/components/Box';
import { ConfirmModalContent, openFormDialog } from '@clowdy/components/modals';
import { Show } from '@clowdy/components/Show';
import { Switch } from '@clowdy/components/Switch';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { AttentionCircle, Trash } from '@clowdy/icons/14';
import { errorMessage } from '@clowdy/lib';
import { type Chat, isTerminalRunStatus } from '@clowdy/protocol';
import { observer } from 'mobx-react-lite';
import { type ReactNode, useEffect, useId, useRef, useState } from 'react';

import { PathText } from '../../shared/PathText';
import { worktreeLabel } from '../agents/workspaceChoice';
import { worktreeKey } from '../agents/worktreeCards';
import {
    affectedChats,
    deleteSwitchLabel,
    readOriginRemoval,
    readRemoval,
    refreshWorktreeTarget,
    removalConsequence,
    removeWorktree,
} from './worktreeActions';
import { branchWarning, deleteBranchByDefault, reconcileChoice, removalPlan, strandedWarning } from './worktreeView';

import type { OriginRemoval, RemovalRead, WorktreeTarget } from './worktreeActions';
import type { RemovalPlan, RemoveChoice } from './worktreeView';

type ShownWorktree = { path: string; branch?: string; head?: string };

/** The plan shown while a worktree the list did not describe is read. */
const READING_PLAN: RemovalPlan = {
    kind: 'plain',
    title: '',
    get confirmLabel() {
        return m.desktop_worktree_remove_action();
    },
    notes: [],
    stranded: false,
};

interface RemoveMessageProps {
    worktree: ShownWorktree;
    plan: RemovalPlan;
    choice: RemoveChoice;
    onChoice: (choice: RemoveChoice) => void;
    count: number;
    affected: readonly Chat[];
    outsideUnarchived: number;
    locked: boolean;
    origin?: OriginRemoval;
    deleteOrigin: boolean;
    onDeleteOrigin: (selected: boolean) => void;
}

/**
 * The worktree's path, deletion switches, and one summary alert of what will happen.
 * A detached HEAD has no branch to offer, and when its commits are not in the base the summary warns that commits may be lost.
 */
export function RemoveMessage({
    worktree,
    plan,
    choice,
    onChoice,
    count,
    affected,
    outsideUnarchived,
    locked,
    origin,
    deleteOrigin,
    onDeleteOrigin,
}: RemoveMessageProps) {
    const { deleteBranch, disposition } = choice;
    const warning = deleteBranch && plan.branch ? branchWarning(plan.branch) : undefined;
    const warningId = useId();
    const summary = removalConsequence(affected, disposition, outsideUnarchived);

    const consequences: { key: string; id?: string; text: string; warn?: boolean }[] = [];
    if (plan.kind === 'discard' || plan.kind === 'record') {
        for (const note of plan.notes) consequences.push({ key: note, text: note, warn: plan.kind === 'discard' });
    }
    if (summary) consequences.push({ key: 'chats', text: summary, warn: disposition === 'delete' });
    if (warning) consequences.push({ key: 'branch', id: warningId, text: warning, warn: true });
    if (plan.stranded) consequences.push({ key: 'stranded', text: strandedWarning(), warn: true });

    const hasWarning = consequences.some(item => item.warn);

    return (
        <Box gap="md">
            <PathText path={worktree.path} variant="sm" color="secondary" />

            {(count > 0 || plan.branch) && (
                <Box gap="sm">
                    {count > 0 && (
                        <Switch
                            size="sm"
                            isDisabled={locked}
                            isSelected={disposition === 'delete'}
                            onChange={selected =>
                                onChoice({
                                    ...choice,
                                    chatsTouched: true,
                                    disposition: selected ? 'delete' : 'archive',
                                })
                            }
                        >
                            {deleteSwitchLabel(affected)}
                        </Switch>
                    )}
                    <Show when={plan.branch}>
                        {branch => (
                            <>
                                <Switch
                                    size="sm"
                                    isDisabled={locked}
                                    isSelected={deleteBranch}
                                    aria-label={m.desktop_delete_branch_named({ name: branch.name })}
                                    aria-describedby={warning ? warningId : undefined}
                                    onChange={selected =>
                                        onChoice({ ...choice, branchTouched: true, deleteBranch: selected })
                                    }
                                >
                                    {m.desktop_worktree_delete_branch()}
                                </Switch>
                                {deleteBranch && origin && (
                                    <Switch
                                        size="sm"
                                        isDisabled={locked}
                                        isSelected={deleteOrigin}
                                        onChange={onDeleteOrigin}
                                    >
                                        {m.desktop_settings_worktree_origin_branch_remove({
                                            branch: origin.expectedOrigin.branch,
                                        })}
                                    </Switch>
                                )}
                            </>
                        )}
                    </Show>
                </Box>
            )}

            <Show when={consequences.length > 0}>
                <Alert color={hasWarning ? 'warning' : undefined} role="status">
                    <AlertIcon>
                        <AttentionCircle />
                    </AlertIcon>
                    <AlertDescription>
                        <Box gap="xs">
                            {consequences.map(item => (
                                <div key={item.key} id={item.id}>
                                    {item.text}
                                </div>
                            ))}
                        </Box>
                    </AlertDescription>
                </Alert>
            </Show>
        </Box>
    );
}

/** The chats the store links to the worktree before Git is read, or `undefined` when the store cannot tell. */
function previewChatsOf(target: WorktreeTarget) {
    const state = target.root.projectState(target.projectId);
    if (!state || state.status !== 'ready') return undefined;
    try {
        return affectedChats(
            target.preview ?? { path: target.path, workspaceId: target.workspaceId, chats: [] },
            { chats: [...state.chats.values()], runs: [...state.runs.values()] },
            target.folderId
        );
    } catch {
        return undefined;
    }
}

function removeTitle(worktree: ShownWorktree, plan: RemovalPlan, forgotten: boolean): string {
    const name = worktree.branch || worktree.head ? worktreeLabel(worktree) : '';

    if (forgotten)
        return name ? m.desktop_worktree_finish_removal_named({ name }) : m.desktop_worktree_finish_removal();
    if (plan.kind === 'record')
        return name ? m.desktop_worktree_remove_record_named({ name }) : m.desktop_workspace_remove_record_text();
    return name ? m.desktop_worktree_remove_named({ name }) : m.desktop_workspace_remove_worktree_text();
}

/**
 * Opens on the list's preview and reads Git and the chats again; Remove stays off until that read is in. A refused removal requires a fresh confirmation.
 */
const ReadRemoval = observer(function ReadRemoval({
    target,
    targetKey,
}: {
    target: WorktreeTarget;
    targetKey: string;
}) {
    const [previewChats] = useState(() => previewChatsOf(target));
    const [choice, setChoice] = useState<RemoveChoice>(() => ({
        deleteBranch: !!target.preview && deleteBranchByDefault(target.preview),
        disposition: 'archive',
    }));
    const [read, setRead] = useState<RemovalRead>();
    const [readFailure, setReadFailure] = useState<string>();
    const [origin, setOrigin] = useState<OriginRemoval>();
    const [deleteOrigin, setDeleteOrigin] = useState(false);
    const [attempt, setAttempt] = useState(0);

    const projectState = target.root.projectState(target.projectId);
    const activeRunCount =
        projectState && projectState.status === 'ready'
            ? [...projectState.runs.values()].filter(run => !isTerminalRunStatus(run.status)).length
            : 0;
    const prevActiveRef = useRef(activeRunCount);

    useEffect(() => {
        const prev = prevActiveRef.current;
        prevActiveRef.current = activeRunCount;
        if (readFailure && activeRunCount < prev) {
            setReadFailure(undefined);
            setAttempt(n => n + 1);
        }
    }, [activeRunCount, readFailure]);

    useEffect(() => {
        let active = true;
        readRemoval(target, { worktree: target.preview, label: target.previewLabel, chats: previewChats }).then(
            next => {
                if (!active) return;
                setReadFailure(undefined);
                setChoice(current =>
                    next.forgotten
                        ? { ...current, deleteBranch: false, disposition: 'archive' }
                        : reconcileChoice(current, next.worktree, next.drift)
                );
                setRead(next);
            },
            error => {
                if (!active) return;
                setReadFailure(errorMessage(error, "Couldn't read the worktree"));
                void refreshWorktreeTarget(target).catch(() => undefined);
            }
        );
        return () => {
            active = false;
        };
    }, [target, previewChats, attempt]);

    useEffect(() => {
        if (!read || read.forgotten || !choice.deleteBranch) return;
        let active = true;
        void readOriginRemoval(target, read.worktree).then(
            result => {
                if (active) setOrigin(result);
            },
            () => {
                if (active) setOrigin(undefined);
            }
        );
        return () => {
            active = false;
        };
    }, [target, read, choice.deleteBranch]);

    const worktree: ShownWorktree = read?.forgotten
        ? (target.preview ?? { path: target.path, branch: target.previewLabel })
        : (read?.worktree ?? target.preview ?? { path: target.path, branch: target.previewLabel });
    const plan = read?.plan ?? (target.preview ? removalPlan(target.preview) : READING_PLAN);
    const chats = read?.chats ?? previewChats;

    return (
        <ConfirmModalContent
            title={removeTitle(worktree, plan, read?.forgotten ?? false)}
            message={
                <RemoveMessage
                    worktree={worktree}
                    plan={plan}
                    choice={choice}
                    onChoice={next => {
                        if (!next.deleteBranch) {
                            setDeleteOrigin(false);
                            setOrigin(undefined);
                        }
                        setChoice(next);
                    }}
                    count={chats?.ids.size ?? 0}
                    affected={chats?.affected ?? []}
                    outsideUnarchived={chats?.outsideUnarchived ?? 0}
                    locked={Boolean(readFailure)}
                    origin={origin}
                    deleteOrigin={deleteOrigin}
                    onDeleteOrigin={setDeleteOrigin}
                />
            }
            confirmLabel={!read && !readFailure ? m.desktop_workspace_checking_worktree_text() : plan.confirmLabel}
            destructive
            // Cancel takes the focus, and Enter in the dialog's body does not remove: only a press on the red button does.
            initialFocus="cancel"
            errorIn="dialog"
            isConfirmDisabled={!read}
            confirmDisabledReason={readFailure}
            onConfirm={() => {
                if (!read) return;
                runningTargets.add(targetKey);
                const label =
                    read.forgotten && !worktree.branch && !worktree.head
                        ? m.desktop_worktree_at_path({ path: worktree.path })
                        : worktreeLabel(worktree);
                const progress = toast.progress({
                    title: m.desktop_worktree_removing_label({ name: label }),
                    icon: Trash,
                    total: 1,
                    initialValue: null,
                    format: () => m.desktop_worktree_removing_label({ name: label }),
                });
                void removeWorktree(target, read, choice, deleteOrigin ? origin : undefined)
                    .then(() =>
                        toast.success({
                            message: read.forgotten
                                ? m.desktop_worktree_finished_removal_label({ name: label })
                                : m.desktop_worktree_removed_label({ name: label }),
                        })
                    )
                    .catch(error =>
                        toast.error({
                            get title() {
                                return m.desktop_workspace_couldn_t_remove_the_worktree();
                            },
                            message: deleteOrigin
                                ? errorMessage(error, m.desktop_worktree_check_before_retrying_removal())
                                : m.desktop_worktree_reopen_removal_to_retry({
                                      error: errorMessage(error, m.common_unknown_error()),
                                  }),
                            timeout: 0,
                        })
                    )
                    .finally(() => {
                        progress.close();
                        runningTargets.delete(targetKey);
                    });
            }}
        />
    );
});

const openTargets = new Set<string>();
const runningTargets = new Set<string>();

/** Open immediately while reading current Git and chat state. */
export async function openRemoveWorktree(target: WorktreeTarget): Promise<void> {
    const key = `${target.projectId}\0${worktreeKey(target.folderId, target.path)}`;
    if (runningTargets.has(key)) {
        toast.info({
            get message() {
                return m.desktop_workspace_this_worktree_is_already_being_removed();
            },
        });
        return;
    }
    if (openTargets.has(key)) return;
    openTargets.add(key);
    openFormDialog({
        layer: 'confirm',
        role: 'alertdialog',
        closeButton: false,
        width: 440,
        onClose: () => openTargets.delete(key),
        component: <ReadRemoval target={target} targetKey={key} />,
    });
}
