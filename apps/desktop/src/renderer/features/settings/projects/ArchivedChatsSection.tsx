import { Button } from '@clowdy/components/Button';
import { openConfirmModal } from '@clowdy/components/modals';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { toast } from '@clowdy/components/Toast';
import { observer } from 'mobx-react-lite';
import { useEffect } from 'react';

import { useRootStore } from '../../../stores';
import { oldArchiveConfirm, oldArchivedChats, oldArchiveSummary } from './archiveCleanup';

import type { ProjectId } from '@clowdy/protocol';

const active = new WeakMap<object, Set<ProjectId>>();

/**
 * On a space's page: the chats of this space that have been archived for more than 30 days.
 * Delete removes those chats and the threads under them. Other spaces, folders and worktrees stay.
 */
export const ArchivedChatsSection = observer(function ArchivedChatsSection({ projectId }: { projectId: ProjectId }) {
    const root = useRootStore();

    useEffect(() => {
        root.prepareProject(projectId);
    }, [root, projectId]);

    const state = root.projectState(projectId);
    const project = root.projects.find(candidate => candidate.id === projectId);
    const ready = state?.status === 'ready';
    const plan = ready ? oldArchivedChats([...state.chats.values()], [...state.runs.values()], Date.now()) : undefined;
    const description =
        state?.status === 'failed'
            ? "Couldn't read this space's chats"
            : plan
              ? oldArchiveSummary(plan)
              : "Reading this space's chats";

    return (
        <SettingsLayout.Section title="Archived chats">
            <SettingsLayout.Card>
                <SettingsLayout.Row title="Older than 30 days" description={description}>
                    <Button
                        color="danger"
                        isDisabled={!plan || plan.chats.length === 0}
                        onPress={() => {
                            if (!plan || !project || plan.chats.length === 0) return;

                            const dialog = oldArchiveConfirm(project.name, plan);

                            openConfirmModal({
                                ...dialog,
                                confirmLabel: 'Delete chats',
                                destructive: true,
                                onConfirm: () => {
                                    let running = active.get(root);
                                    if (!running) {
                                        running = new Set();
                                        active.set(root, running);
                                    }
                                    if (running.has(projectId)) {
                                        toast.info({ message: 'Chat deletion is already running' });
                                        return;
                                    }
                                    running.add(projectId);
                                    const progress = toast.progress({
                                        title: 'Deleting archived chats',
                                        total: plan.chats.length,
                                    });
                                    void (async () => {
                                        let removed = 0;
                                        const failures: string[] = [];
                                        for (const chat of plan.chats) {
                                            try {
                                                const result = await root.command({
                                                    type: 'chat.delete',
                                                    chatId: chat.id,
                                                });
                                                if (!result.ok) throw new Error(result.error.message);
                                                removed++;
                                            } catch (error) {
                                                failures.push(
                                                    `${chat.title || chat.id}: ${error instanceof Error ? error.message : 'Something went wrong'}`
                                                );
                                            } finally {
                                                progress.update(removed + failures.length);
                                            }
                                        }
                                        if (failures.length) {
                                            toast.warning({
                                                title: 'Archived chat deletion finished',
                                                message: `${removed} deleted, ${failures.length} failed. Try again for the remaining chats`,
                                                timeout: 0,
                                                action: {
                                                    label: 'View details',
                                                    onPress: () =>
                                                        openConfirmModal({
                                                            title: 'Chats not deleted',
                                                            message: failures.join('\n'),
                                                            confirmLabel: 'OK',
                                                            showCancel: false,
                                                            onConfirm: () => {},
                                                        }),
                                                },
                                            });
                                        } else {
                                            toast.success({
                                                message: `Deleted ${removed} archived ${removed === 1 ? 'chat' : 'chats'}`,
                                            });
                                        }
                                    })().finally(() => {
                                        progress.close();
                                        running.delete(projectId);
                                    });
                                },
                            });
                        }}
                    >
                        Delete chats
                    </Button>
                </SettingsLayout.Row>
            </SettingsLayout.Card>
        </SettingsLayout.Section>
    );
});
