import { Button } from '@clowdy/components/Button';
import { GridList, GridListItem } from '@clowdy/components/List';
import { DialogLayout, openFormDialog } from '@clowdy/components/modals';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { observer } from 'mobx-react-lite';
import { useEffect, useState } from 'react';

import { ProjectProvider, RootStoreProvider } from '../../stores';
import { UNSUPPORTED_REASON } from '../backends/taskSource';
import { LabelForm } from './LabelForm';
import styles from './ManageLabelsDialog.module.css';
import { countCarrying, SWATCH_COLORS } from './taskLabels';

import type { TaskLabel } from '@clowdy/protocol';
import type { ProjectState, RootStore } from '../../stores';

interface ManageLabelsProps {
    root: RootStore;
    project: ProjectState;
}

export function openManageLabels({ root, project }: ManageLabelsProps): void {
    void project.source?.ensureLoaded();
    openFormDialog({
        width: 480,
        ariaLabel: m.desktop_workspace_manage_labels(),
        component: (
            <RootStoreProvider value={root}>
                <ProjectProvider value={project}>
                    <ManageLabels project={project} />
                </ProjectProvider>
            </RootStoreProvider>
        ),
    });
}

const ManageLabels = observer(function ManageLabels({ project }: { project: ProjectState }) {
    const [editing, setEditing] = useState<TaskLabel>();
    const [creating, setCreating] = useState(false);
    const readOnly = project.source && !project.source.supports('labelAdmin');
    const tasks = [...project.tasks.values(), ...project.archivedKnown.values()];

    useEffect(() => {
        void project.source?.ensureLoaded();
    }, [project.source]);

    return (
        <DialogLayout
            title={m.desktop_workspace_manage_labels()}
            description={readOnly ? UNSUPPORTED_REASON.labelAdmin : m.desktop_labels_shared_space()}
        >
            {editing && !readOnly ? (
                <LabelForm
                    key={editing.id}
                    label={editing}
                    carriers={countCarrying(tasks, editing.id)}
                    isCreating={creating}
                    confirmInDialog
                    onBack={() => setEditing(undefined)}
                />
            ) : (
                <>
                    <Text variant="xs" color="secondary">
                        {m.desktop_task_counts_desc()}
                    </Text>
                    <GridList aria-label={m.desktop_workspace_space_labels()} className={styles.list}>
                        {project.labels.map(label => (
                            <GridListItem
                                key={label.id}
                                id={label.id}
                                textValue={label.name}
                                onAction={
                                    readOnly
                                        ? undefined
                                        : () => {
                                              setCreating(false);
                                              setEditing(label);
                                          }
                                }
                                startAffix={<span className={styles.dot} style={{ backgroundColor: label.color }} />}
                                endAffix={
                                    <Text
                                        color="secondary"
                                        variant="sm"
                                    >{`${countCarrying(tasks, label.id)} ${countCarrying(tasks, label.id) === 1 ? 'task' : 'tasks'}`}</Text>
                                }
                                text={label.name}
                            />
                        ))}
                    </GridList>
                    {!readOnly && (
                        <Button
                            size="sm"
                            onPress={() => {
                                setCreating(true);
                                setEditing({ id: '@new', name: '', color: SWATCH_COLORS[1]! } as TaskLabel);
                            }}
                        >
                            {m.desktop_workspace_create_label()}
                        </Button>
                    )}
                </>
            )}
        </DialogLayout>
    );
});
