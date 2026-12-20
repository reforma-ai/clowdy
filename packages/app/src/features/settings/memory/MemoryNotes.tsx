import { Button } from '@clowdy/components/Button';
import { Chip } from '@clowdy/components/Chip';
import { openConfirmModal, openFormDialog } from '@clowdy/components/modals';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { ShimmerBlock } from '@clowdy/components/Shimmer';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { Plus, Trash } from '@clowdy/icons/14';
import { observer } from 'mobx-react-lite';
import { useEffect, useState } from 'react';

import { useRootStore } from '../../../stores';
import { reasonOf } from '../../remote/remoteActions';
import { ReadFailed } from '../ReadFailed';
import { MemoryNoteForm } from './MemoryNoteDialog';
import styles from './MemoryPage.module.css';
import { MemoryNotes, type MemoryScope, typeLabel } from './memoryStore';

import type { MemoryNote, MemoryNoteSummary } from '@clowdy/protocol';

/** The notes of one scope, over the Memory page: a note is made and edited in a dialog, and deleted after a confirmation. */
export const MemoryNotesPage = observer(function MemoryNotesPage({ scope }: { scope: MemoryScope }) {
    const { backends } = useRootStore();
    const [store] = useState(() => new MemoryNotes(backends!, scope));
    /** The note whose full text is being read before its dialog opens. */
    const [reading, setReading] = useState<string>();

    useEffect(() => {
        void store.load();
    }, [store]);

    const openDialog = (note?: MemoryNote) => {
        openFormDialog({ width: 560, component: <MemoryNoteForm store={store} note={note} /> });
    };

    const edit = async (summary: MemoryNoteSummary) => {
        setReading(summary.id);

        try {
            openDialog(await store.read(summary.id));
        } catch (error) {
            toast.error({ message: m.desktop_memory_couldnt_read_note({ error: reasonOf(error) }) });
        } finally {
            setReading(undefined);
        }
    };

    const confirmRemove = (note: MemoryNoteSummary) => {
        openConfirmModal({
            title: m.desktop_memory_delete_confirm({ name: note.name }),
            message: m.desktop_memory_delete_confirm_description(),
            confirmLabel: m.common_delete(),
            destructive: true,
            initialFocus: 'cancel',
            onConfirm: async () => {
                const error = await store.remove(note.id);

                if (error) throw new Error(m.desktop_memory_couldnt_delete({ error }));
                toast.success({ message: m.desktop_memory_deleted() });
            },
        });
    };

    const newNote = (
        <Button color="contrast" size="sm" onPress={() => openDialog()}>
            <Plus aria-hidden="true" /> {m.desktop_memory_new_note()}
        </Button>
    );

    return (
        <>
            <SettingsLayout.Intro>{store.whereLine}</SettingsLayout.Intro>
            <SettingsLayout.Page>
                <SettingsLayout.Section
                    title={m.desktop_memory_notes()}
                    aside={
                        store.status === 'ready' && (
                            <Text variant="xs" color="secondary">
                                {store.notes.length}
                            </Text>
                        )
                    }
                >
                    {store.status === 'loading' ? (
                        <NotesSkeleton />
                    ) : store.status === 'failed' ? (
                        <ReadFailed
                            message={m.desktop_memory_couldnt_read({ error: store.error })}
                            onRetry={() => void store.load()}
                        />
                    ) : store.status === 'missing' ? (
                        <SettingsLayout.EmptyCard label={m.desktop_memory_unavailable()} />
                    ) : store.notes.length === 0 ? (
                        <SettingsLayout.EmptyCard label={m.desktop_memory_no_notes()} action={newNote} />
                    ) : (
                        <>
                            <SettingsLayout.Card as="ul" divided aria-label={m.desktop_memory_notes()}>
                                {store.notes.map(note => (
                                    <NoteRow
                                        key={note.id}
                                        note={note}
                                        writtenLine={store.writtenLine(note)}
                                        isReading={reading === note.id}
                                        onEdit={() => void edit(note)}
                                        onRemove={() => confirmRemove(note)}
                                    />
                                ))}
                            </SettingsLayout.Card>
                            <SettingsLayout.ListActions>{newNote}</SettingsLayout.ListActions>
                        </>
                    )}
                </SettingsLayout.Section>
            </SettingsLayout.Page>
        </>
    );
});

/** One note: its name and type, its line, who wrote it and when, then Edit and Delete. */
function NoteRow({
    note,
    writtenLine,
    isReading,
    onEdit,
    onRemove,
}: {
    note: MemoryNoteSummary;
    writtenLine: string;
    isReading: boolean;
    onEdit: () => void;
    onRemove: () => void;
}) {
    return (
        <SettingsLayout.Block as="li" className={styles.row}>
            <div className={styles.body}>
                <div className={styles.titleLine}>
                    <Text variant="sm" weight="medium" truncate className={styles.name}>
                        {note.name}
                    </Text>
                    <Chip size="xs" tone="neutral">
                        {typeLabel(note.type)}
                    </Chip>
                </div>
                <Text variant="sm" color="secondary" className={styles.summary}>
                    {note.description}
                </Text>
                <Text variant="xs" color="secondary">
                    {writtenLine}
                </Text>
            </div>
            <SettingsLayout.RowActions>
                <Button
                    variant="ghost"
                    size="sm"
                    isPending={isReading}
                    onPress={onEdit}
                    aria-label={m.desktop_edit_name({ name: note.name })}
                >
                    {m.desktop_settings_copy_edit()}
                </Button>
                <Button
                    variant="filling"
                    color="danger"
                    size="sm"
                    iconOnly
                    tooltip={m.desktop_memory_delete()}
                    isDisabled={isReading}
                    onPress={onRemove}
                    aria-label={m.desktop_memory_delete_named({ name: note.name })}
                >
                    <Trash aria-hidden="true" />
                </Button>
            </SettingsLayout.RowActions>
        </SettingsLayout.Block>
    );
}

function NotesSkeleton() {
    return (
        <div role="status" aria-label={m.desktop_memory_loading()}>
            <SettingsLayout.Card divided>
                {[0, 1].map(row => (
                    <SettingsLayout.Block key={row} className={styles.skeletonRow}>
                        <div className={styles.skeletonBody}>
                            <ShimmerBlock className={styles.skeletonTitle} />
                            <ShimmerBlock className={styles.skeletonLine} />
                        </div>
                    </SettingsLayout.Block>
                ))}
            </SettingsLayout.Card>
        </div>
    );
}
