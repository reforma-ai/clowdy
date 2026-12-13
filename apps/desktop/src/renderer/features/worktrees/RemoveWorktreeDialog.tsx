import { Alert, AlertDescription, AlertIcon } from '@clowdy/components/Alert';
import { Box } from '@clowdy/components/Box';
import { For } from '@clowdy/components/For';
import { ConfirmModalContent, openFormDialog } from '@clowdy/components/modals';
import { Show } from '@clowdy/components/Show';
import { Switch } from '@clowdy/components/Switch';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { AttentionCircle } from '@clowdy/icons/14';
import { errorMessage } from '@clowdy/lib';
import { useEffect, useId, useState } from 'react';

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

import type { Chat } from '@clowdy/protocol';
import type { ReactNode } from 'react';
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

function Risk({ children, id }: { children: ReactNode; id?: string }) {
    return (
        <Alert color="warning" role="status">
            <AlertIcon>
                <AttentionCircle />
            </AlertIcon>
            <AlertDescription id={id}>{children}</AlertDescription>
        </Alert>
    );
}

function removeTitle(worktree: ShownWorktree, plan: RemovalPlan, forgotten: boolean): string {
    const name = worktree.branch || worktree.head ? worktreeLabel(worktree) : '';

    if (forgotten)
        return name ? m.desktop_worktree_finish_removal_named({ name }) : m.desktop_worktree_finish_removal();
    if (plan.kind === 'record')
        return name ? m.desktop_worktree_remove_record_named({ name }) : m.desktop_workspace_remove_record_text();
    return name ? m.desktop_worktree_remove_named({ name }) : m.desktop_workspace_remove_worktree_text();
}

interface RemoveMessageProps {
    worktree: ShownWorktree;
    plan: RemovalPlan;
    choice: RemoveChoice;
    onChoice: (choice: RemoveChoice) => void;
    count: number;
    affected: readonly Chat[];
    outsideUnarchived: number;
    locked: boolean;
    readFailure?: string;
}

/**
 * The worktree's path and removal consequences. Deleting chats or the branch is an explicit choice; a detached HEAD has no branch to offer, and when its commits are not in
 * the base the dialog warns that commits may be lost.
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
    readFailure,
}: RemoveMessageProps) {
    const { deleteBranch, disposition } = choice;
    const warning = deleteBranch && plan.branch ? branchWarning(plan.branch) : undefined;
    const warningId = useId();
    const summary = removalConsequence(affected, disposition, outsideUnarchived);

    return (
        <Box gap="xl">
            <PathText path={worktree.path} variant="sm" color="secondary" />

            {plan.kind !== 'plain' && (
                <Box gap="xs">
                    <For each={plan.notes}>
                        {note =>
                            plan.kind === 'discard' ? (
                                <Risk key={note}>{note}</Risk>
                            ) : plan.kind === 'record' ? (
                                <Text key={note} variant="md" color="secondary">
                                    {note}
                                </Text>
                            ) : null
                        }
                    </For>
                </Box>
            )}
            {summary && (
                <Text variant="sm" color={disposition === 'delete' ? 'warning' : 'secondary'}>
                    {summary}
                </Text>
            )}

            {(count > 0 || plan.branch) && (
                <Box gap="md">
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
                            <Box gap="xl">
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
                                <Show when={warning}>{text => <Risk id={warningId}>{text}</Risk>}</Show>
                            </Box>
                        )}
                    </Show>
                </Box>
            )}

            <Show when={plan.stranded}>
                <Risk>{strandedWarning()}</Risk>
            </Show>
            <Show when={readFailure}>
                {text => (
                    <Alert color="danger" role="alert">
                        <AlertIcon>
                            <AttentionCircle />
                        </AlertIcon>
                        <AlertDescription>{m.desktop_worktree_reopen_after_failure({ error: text })}</AlertDescription>
                    </Alert>
                )}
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

/**
 * Opens on the list's preview and reads Git and the chats again; Remove stays off until that read is in. A refused removal requires a fresh confirmation.
 */
function ReadRemoval({ target, targetKey }: { target: WorktreeTarget; targetKey: string }) {
    const [previewChats] = useState(() => previewChatsOf(target));
    const [choice, setChoice] = useState<RemoveChoice>(() => ({
        deleteBranch: !!target.preview && deleteBranchByDefault(target.preview),
        disposition: 'archive',
    }));
    const [read, setRead] = useState<RemovalRead>();
    const [readFailure, setReadFailure] = useState<string>();
    const [origin, setOrigin] = useState<OriginRemoval>();
    const [deleteOrigin, setDeleteOrigin] = useState(false);

    useEffect(() => {
        let active = true;
        readRemoval(target, { worktree: target.preview, label: target.previewLabel, chats: previewChats }).then(
            next => {
                if (!active) return;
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
    }, [target, previewChats]);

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
                <Box gap="md">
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
                        locked={false}
                        readFailure={readFailure}
                    />
                    {choice.deleteBranch && origin && (
                        <Switch size="sm" isSelected={deleteOrigin} onChange={setDeleteOrigin}>
                            {m.desktop_settings_worktree_origin_branch_remove({ branch: origin.expectedOrigin.branch })}
                        </Switch>
                    )}
                </Box>
            }
            confirmLabel={!read && !readFailure ? m.desktop_workspace_checking_worktree_text() : plan.confirmLabel}
            destructive
            // Cancel takes the focus, and Enter in the dialog's body does not remove: only a press on the red button does.
            initialFocus="cancel"
            errorIn="dialog"
            isConfirmDisabled={!read}
            onConfirm={() => {
                if (!read) return;
                runningTargets.add(targetKey);
                const label =
                    read.forgotten && !worktree.branch && !worktree.head
                        ? m.desktop_worktree_at_path({ path: worktree.path })
                        : worktreeLabel(worktree);
                const progress = toast.progress({
                    title: m.desktop_worktree_removing_label({ name: label }),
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
}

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
