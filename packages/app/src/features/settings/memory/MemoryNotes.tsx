import { Button } from '@clowdy/components/Button';
import { Chip } from '@clowdy/components/Chip';
import { ConfirmButton } from '@clowdy/components/ConfirmButton';
import { FormField } from '@clowdy/components/FormField';
import { Input } from '@clowdy/components/Input';
import { GridList, GridListItem, ListBoxItem } from '@clowdy/components/List';
import { Select } from '@clowdy/components/Select';
import { SettingsLayout, useSettingsLayout } from '@clowdy/components/SettingsLayout';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { Plus } from '@clowdy/icons/14';
import { MEMORY_LIMITS, MEMORY_NAME_PATTERN, MEMORY_NOTE_TYPES, MEMORY_RESERVED_NAMES } from '@clowdy/protocol';
import { observer } from 'mobx-react-lite';
import { useEffect, useState } from 'react';

import { useRootStore } from '../../../stores';
import { inputOf } from '../../memory/memoryApi';
import { reasonOf } from '../../remote/remoteActions';
import { MarkdownPlate } from '../../tasks/MarkdownPlate';
import styles from './MemoryPage.module.css';
import { MemoryNotes, type MemoryScope, typeLabel } from './memoryStore';

import type { MemoryNote, MemoryNoteInput } from '@clowdy/protocol';

const NEW_NOTE = 'new';
const TYPE_OPTIONS = MEMORY_NOTE_TYPES.map(id => ({ id }));

/** The notes of one scope, over the Memory page; a note opens over them. */
export const MemoryNotesPage = observer(function MemoryNotesPage({ scope }: { scope: MemoryScope }) {
    const { backends } = useRootStore();
    const { stack, push, pop } = useSettingsLayout();
    const [store] = useState(() => new MemoryNotes(backends!, scope));
    const opened = stack[1]?.id;
    const noteId = opened?.startsWith(`${scope.key}/`) ? opened.slice(scope.key.length + 1) : undefined;

    useEffect(() => {
        void store.load();
    }, [store]);

    const open = (id: string, label: string) => push({ id: `${scope.key}/${id}`, label });

    return (
        <>
            <SettingsLayout.Pane paneKey={opened}>
                {noteId && (
                    <NoteEditor
                        key={noteId}
                        store={store}
                        noteId={noteId === NEW_NOTE ? undefined : noteId}
                        onDone={pop}
                    />
                )}
            </SettingsLayout.Pane>
            <SettingsLayout.Intro>{store.whereLine}</SettingsLayout.Intro>
            <SettingsLayout.Page>
                <SettingsLayout.Section
                    title={m.desktop_memory_notes()}
                    action={
                        store.status === 'ready' && (
                            <Button
                                variant="bordered"
                                color="secondary"
                                size="sm"
                                onPress={() => open(NEW_NOTE, m.desktop_memory_new_note())}
                            >
                                <Plus />
                                {m.desktop_memory_new_note()}
                            </Button>
                        )
                    }
                >
                    {store.status === 'loading' ? (
                        <Text role="status" color="secondary">
                            {m.desktop_memory_loading()}
                        </Text>
                    ) : store.status === 'failed' ? (
                        <Text role="alert" color="danger">
                            {m.desktop_memory_couldnt_read({ error: store.error })}
                        </Text>
                    ) : store.status === 'missing' ? (
                        <SettingsLayout.EmptyCard label={m.desktop_memory_unavailable()} />
                    ) : store.notes.length === 0 ? (
                        <SettingsLayout.EmptyCard label={m.desktop_memory_no_notes()} />
                    ) : (
                        <SettingsLayout.Card>
                            <div className={styles.list}>
                                <GridList aria-label={m.desktop_memory_notes()} keyboardNavigationBehavior="tab">
                                    {store.notes.map(note => (
                                        <GridListItem
                                            key={note.id}
                                            id={note.id}
                                            textValue={note.name}
                                            text={note.name}
                                            stacked
                                            description={note.description}
                                            endAffix={
                                                <span className={styles.end}>
                                                    <Text variant="xs" color="secondary">
                                                        {store.writtenLine(note)}
                                                    </Text>
                                                    <Chip tone="neutral" size="xs">
                                                        {typeLabel(note.type)}
                                                    </Chip>
                                                </span>
                                            }
                                            onAction={() => open(note.id, note.name)}
                                        />
                                    ))}
                                </GridList>
                            </div>
                        </SettingsLayout.Card>
                    )}
                </SettingsLayout.Section>
            </SettingsLayout.Page>
        </>
    );
});

const blank = (scope: MemoryScope): MemoryNoteInput => ({
    name: '',
    description: '',
    type: scope.spaceId === undefined ? 'user' : 'project',
    body: '',
});

/** What `draft` changes in `note`: only those fields are sent, as the backend refuses a change that changes nothing. */
function changesOf(note: MemoryNote, draft: MemoryNoteInput): Partial<MemoryNoteInput> {
    return Object.fromEntries(
        (Object.keys(draft) as Array<keyof MemoryNoteInput>)
            .filter(key => draft[key] !== note[key])
            .map(key => [key, draft[key]])
    );
}

function nameProblem(name: string): string | undefined {
    if (name === '') return undefined;
    if (name.length > MEMORY_LIMITS.name || !MEMORY_NAME_PATTERN.test(name)) return m.desktop_memory_name_invalid();
    if (MEMORY_RESERVED_NAMES.includes(name)) return m.desktop_memory_name_reserved();
    return undefined;
}

/** One note to read and edit, or a new one: its name, line, type and Markdown body, saved with the revision it was read at. */
const NoteEditor = observer(function NoteEditor({
    store,
    noteId,
    onDone,
}: {
    store: MemoryNotes;
    noteId: string | undefined;
    onDone: () => void;
}) {
    const [note, setNote] = useState<MemoryNote>();
    const [draft, setDraft] = useState<MemoryNoteInput>(() => blank(store.scope));
    const [loadError, setLoadError] = useState('');
    const [notice, setNotice] = useState('');
    /** The version another writer saved while this one was being edited, until it is shown or the edit is saved over it. */
    const [latest, setLatest] = useState<MemoryNote>();
    const [pending, setPending] = useState(false);
    // A new body from the backend replaces the editor's own: it is made anew for it.
    const [generation, setGeneration] = useState(0);

    const show = (loaded: MemoryNote) => {
        setNote(loaded);
        setDraft(inputOf(loaded));
        setGeneration(value => value + 1);
    };
    const reload = async (id: string) => {
        try {
            show(await store.read(id));
            setLoadError('');
        } catch (error) {
            setLoadError(reasonOf(error));
        }
    };

    useEffect(() => {
        if (noteId) void reload(noteId);
    }, [noteId]);

    if (noteId && loadError)
        return (
            <Text role="alert" color="danger">
                {m.desktop_memory_couldnt_read_note({ error: loadError })}
            </Text>
        );

    if (noteId && !note)
        return (
            <Text role="status" color="secondary">
                {m.desktop_memory_loading()}
            </Text>
        );

    const problem = nameProblem(draft.name);
    const changes = note ? changesOf(note, draft) : draft;
    const complete = draft.name !== '' && !problem && draft.description.trim() !== '';
    const canSave = complete && !pending && Object.keys(changes).length > 0;
    const set = (patch: Partial<MemoryNoteInput>) => setDraft(current => ({ ...current, ...patch }));

    const save = async () => {
        setPending(true);
        setNotice('');
        setLatest(undefined);

        const result = note ? await store.update(note, changes) : await store.create(draft);

        setPending(false);

        if (result.ok) {
            toast.success({ message: m.desktop_memory_saved() });
            if (note) show(result.note);
            else onDone();
            return;
        }

        if (!result.conflict) {
            toast.error({ message: m.desktop_memory_couldnt_save({ error: result.message }) });
            return;
        }

        if (!note) {
            setNotice(m.desktop_memory_name_taken());
            return;
        }

        // A stale revision: the note changed meanwhile. The edit stays in the fields on top of the latest revision, so a second Save
        // replaces it knowingly, or the latest version can be shown instead. The same revision: the new name is taken.
        const fresh = await store.read(note.id).catch(() => undefined);

        if (fresh && fresh.revision !== note.revision) {
            setNote(fresh);
            setLatest(fresh);
            setNotice(m.desktop_memory_conflict());
        } else setNotice(m.desktop_memory_name_taken());
    };

    const remove = async () => {
        if (!note) return;

        const error = await store.remove(note.id);

        if (error) toast.error({ message: m.desktop_memory_couldnt_delete({ error }) });
        else {
            toast.success({ message: m.desktop_memory_deleted() });
            onDone();
        }
    };

    return (
        <SettingsLayout.Page>
            {note && <SettingsLayout.Intro>{store.writtenLine(note)}</SettingsLayout.Intro>}
            <div className={styles.fields}>
                {notice && (
                    <div className={styles.notice}>
                        <Text role="alert" color="danger">
                            {notice}
                        </Text>
                        {latest && (
                            <Button
                                variant="bordered"
                                color="secondary"
                                size="sm"
                                isDisabled={pending}
                                onPress={() => {
                                    show(latest);
                                    setLatest(undefined);
                                    setNotice('');
                                }}
                            >
                                {m.desktop_memory_show_latest()}
                            </Button>
                        )}
                    </div>
                )}
                <FormField layout="vertical" isInvalid={Boolean(problem)}>
                    <FormField.Label>{m.desktop_memory_name()}</FormField.Label>
                    <Input
                        type="text"
                        aria-label={m.desktop_memory_name()}
                        value={draft.name}
                        maxLength={MEMORY_LIMITS.name}
                        isDisabled={pending}
                        isInvalid={Boolean(problem)}
                        onChange={name => set({ name })}
                    />
                    {problem ? (
                        <FormField.Error>{problem}</FormField.Error>
                    ) : (
                        <FormField.Description>{m.desktop_memory_name_hint()}</FormField.Description>
                    )}
                </FormField>
                <FormField layout="vertical">
                    <FormField.Label>{m.desktop_memory_description_label()}</FormField.Label>
                    <Input
                        type="text"
                        aria-label={m.desktop_memory_description_label()}
                        value={draft.description}
                        maxLength={MEMORY_LIMITS.description}
                        isDisabled={pending}
                        onChange={description => set({ description: description.replace(/\s*\n\s*/g, ' ') })}
                    />
                    <FormField.Description>{m.desktop_memory_description_hint()}</FormField.Description>
                </FormField>
                <FormField layout="vertical">
                    <FormField.Label>{m.desktop_memory_type()}</FormField.Label>
                    <Select
                        aria-label={m.desktop_memory_type()}
                        size="sm"
                        items={TYPE_OPTIONS}
                        selectedKey={draft.type}
                        isDisabled={pending}
                        onSelectionChange={(key: unknown) => {
                            const type = MEMORY_NOTE_TYPES.find(candidate => candidate === key);
                            if (type) set({ type });
                        }}
                    >
                        {item => <ListBoxItem id={item.id} text={typeLabel(item.id)} />}
                    </Select>
                </FormField>
                <MarkdownPlate
                    key={generation}
                    aria-label={m.desktop_memory_body()}
                    placeholder={m.desktop_memory_body_placeholder()}
                    value={draft.body}
                    editable={!pending}
                    onChange={body => set({ body })}
                />
                <div className={styles.actions}>
                    <Button
                        variant="filled"
                        color="contrast"
                        size="sm"
                        isDisabled={!canSave}
                        onPress={() => void save()}
                    >
                        {note ? m.desktop_memory_save() : m.desktop_memory_create()}
                    </Button>
                    {note && (
                        <ConfirmButton
                            variant="bordered"
                            color="secondary"
                            size="sm"
                            confirmColor="danger"
                            isDisabled={pending}
                            onConfirm={remove}
                        >
                            {m.desktop_memory_delete()}
                        </ConfirmButton>
                    )}
                </div>
            </div>
        </SettingsLayout.Page>
    );
});
