import { Alert, AlertAction, AlertDescription, AlertIcon } from '@clowdy/components/Alert';
import { Button } from '@clowdy/components/Button';
import { FormField } from '@clowdy/components/FormField';
import { Input } from '@clowdy/components/Input';
import { ListBoxItem } from '@clowdy/components/List';
import { useModalContext } from '@clowdy/components/Modal';
import { DialogLayout } from '@clowdy/components/modals';
import { Select } from '@clowdy/components/Select';
import { ShimmerBlock } from '@clowdy/components/Shimmer';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { AttentionTriangle } from '@clowdy/icons/14';
import { MEMORY_LIMITS, MEMORY_NAME_PATTERN, MEMORY_NOTE_TYPES, MEMORY_RESERVED_NAMES } from '@clowdy/protocol';
import { useEffect, useState } from 'react';

import { inputOf } from '../../memory/memoryApi';
import { reasonOf } from '../../remote/remoteActions';
import { MarkdownPlate } from '../../tasks/MarkdownPlate';
import { ReadFailed } from '../ReadFailed';
import styles from './MemoryPage.module.css';
import { type MemoryNotes, type MemoryScope, typeLabel } from './memoryStore';

import type { MemoryNote, MemoryNoteInput, MemoryNoteSummary } from '@clowdy/protocol';

const TYPE_OPTIONS = MEMORY_NOTE_TYPES.map(id => ({ id }));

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

export interface MemoryNoteFormProps {
    store: MemoryNotes;
    /** The note to edit, as the list has it; absent for a new note. Its body is read when the dialog opens. */
    summary?: MemoryNoteSummary;
}

/**
 * Makes or edits one note: its name, line, type and Markdown body, saved with the revision it was read at. An edit opens at once with what the
 * list knows, the fields held, and reads the body in the dialog; a read that fails says so there, with a way to read again.
 */
export function MemoryNoteForm({ store, summary }: MemoryNoteFormProps) {
    const { modal } = useModalContext();
    const [note, setNote] = useState<MemoryNote>();
    const [draft, setDraft] = useState<MemoryNoteInput>(() =>
        summary ? inputOf({ ...summary, body: '' }) : blank(store.scope)
    );
    /** Why the body could not be read; it is read again on Try again. */
    const [readError, setReadError] = useState<string>();
    const [attempt, setAttempt] = useState(0);
    const loading = summary !== undefined && note === undefined;
    /** The name the backend refused as taken, until it is changed. */
    const [takenName, setTakenName] = useState<string>();
    /** The version another writer saved while this one was being edited, until it is shown or the edit is saved over it. */
    const [latest, setLatest] = useState<MemoryNote>();
    const [conflict, setConflict] = useState(false);
    const [pending, setPending] = useState(false);
    // A new body from the backend replaces the editor's own: it is made anew for it.
    const [generation, setGeneration] = useState(0);

    useEffect(() => {
        if (!summary) return;
        let live = true;

        setReadError(undefined);
        store.read(summary.id).then(
            read => {
                if (!live) return;
                setNote(read);
                setDraft(inputOf(read));
                setGeneration(value => value + 1);
            },
            error => {
                if (live) setReadError(reasonOf(error));
            }
        );

        return () => {
            live = false;
        };
    }, [store, summary, attempt]);

    const problem = nameProblem(draft.name) ?? (takenName === draft.name ? m.desktop_memory_name_taken() : undefined);
    const changes = note ? changesOf(note, draft) : draft;
    const complete = draft.name !== '' && !problem && draft.description.trim() !== '';
    const canSave = !loading && complete && Object.keys(changes).length > 0;
    const set = (patch: Partial<MemoryNoteInput>) => setDraft(current => ({ ...current, ...patch }));

    const showLatest = () => {
        if (!latest) return;
        setNote(latest);
        setDraft(inputOf(latest));
        setGeneration(value => value + 1);
        setLatest(undefined);
        setConflict(false);
    };

    const save = async () => {
        // An edit whose note is not read yet has nothing to save over: never a new note in its place.
        if (pending || !canSave || (summary && !note)) return;
        setPending(true);
        setConflict(false);
        setLatest(undefined);

        const result = note ? await store.update(note, changes) : await store.create(draft);

        setPending(false);

        if (result.ok) {
            toast.success({ message: m.desktop_memory_saved() });
            modal.cancel();
            return;
        }

        if (!result.conflict) {
            toast.error({ message: m.desktop_memory_couldnt_save({ error: result.message }) });
            return;
        }

        if (!note) {
            setTakenName(draft.name);
            return;
        }

        // A stale revision: the note changed meanwhile. The edit stays in the fields on top of the latest revision, so a second Save
        // replaces it knowingly, or the latest version can be shown instead. The same revision: the new name is taken.
        const fresh = await store.read(note.id).catch(() => undefined);

        if (fresh && fresh.revision !== note.revision) {
            setNote(fresh);
            setLatest(fresh);
            setConflict(true);
        } else setTakenName(draft.name);
    };

    return (
        <DialogLayout
            title={summary ? m.desktop_memory_edit_note() : m.desktop_memory_new_note()}
            description={summary ? store.writtenLine(note ?? summary) : store.whereLine}
            onSubmit={() => void save()}
            actions={
                <Button type="submit" color="contrast" fullWidth isDisabled={!canSave} isPending={pending}>
                    {summary ? m.desktop_memory_save() : m.desktop_memory_create()}
                </Button>
            }
        >
            {conflict && (
                <Alert color="warning">
                    <AlertIcon>
                        <AttentionTriangle />
                    </AlertIcon>
                    <AlertDescription>{m.desktop_memory_conflict()}</AlertDescription>
                    {latest && (
                        <AlertAction>
                            <Button size="sm" variant="bordered" isDisabled={pending} onPress={showLatest}>
                                {m.desktop_memory_show_latest()}
                            </Button>
                        </AlertAction>
                    )}
                </Alert>
            )}

            <FormField layout="vertical" isInvalid={Boolean(problem)}>
                <FormField.Label>{m.desktop_memory_name()}</FormField.Label>
                <Input
                    type="text"
                    aria-label={m.desktop_memory_name()}
                    value={draft.name}
                    maxLength={MEMORY_LIMITS.name}
                    isDisabled={pending || loading}
                    isInvalid={Boolean(problem)}
                    autoFocus={!summary}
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
                    isDisabled={pending || loading}
                    onChange={description => set({ description: description.replace(/\s*\n\s*/g, ' ') })}
                />
                <FormField.Description>{m.desktop_memory_description_hint()}</FormField.Description>
            </FormField>

            <FormField layout="vertical">
                <FormField.Label>{m.desktop_memory_type()}</FormField.Label>
                <Select
                    aria-label={m.desktop_memory_type()}
                    items={TYPE_OPTIONS}
                    selectedKey={draft.type}
                    isDisabled={pending || loading}
                    onSelectionChange={(key: unknown) => {
                        const type = MEMORY_NOTE_TYPES.find(candidate => candidate === key);
                        if (type) set({ type });
                    }}
                >
                    {item => <ListBoxItem id={item.id} text={typeLabel(item.id)} />}
                </Select>
            </FormField>

            <FormField layout="vertical">
                <FormField.Label>{m.desktop_memory_body()}</FormField.Label>
                {readError ? (
                    <ReadFailed
                        message={m.desktop_memory_couldnt_read_note({ error: readError })}
                        onRetry={() => setAttempt(value => value + 1)}
                    />
                ) : loading ? (
                    <div role="status" aria-label={m.desktop_memory_loading_note()}>
                        <ShimmerBlock className={styles.noteBodySkeleton} />
                    </div>
                ) : (
                    <MarkdownPlate
                        key={generation}
                        isBounded
                        className={styles.noteBody}
                        aria-label={m.desktop_memory_body()}
                        placeholder={m.desktop_memory_body_placeholder()}
                        value={draft.body}
                        onChange={body => set({ body })}
                    />
                )}
            </FormField>
        </DialogLayout>
    );
}
