import { Button } from '@clowdy/components/Button';
import { Chip } from '@clowdy/components/Chip';
import { FormField } from '@clowdy/components/FormField';
import { Input } from '@clowdy/components/Input';
import { GridList, GridListItem } from '@clowdy/components/List';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Text } from '@clowdy/components/Text';
import { Textarea } from '@clowdy/components/Textarea';
import { useEffect, useRef, useState } from 'react';

import { auth, type Session } from '../auth';
import styles from './Administration.module.css';

import type { AiMember } from '@clowdy/protocol';

export function AiProfiles({
    spaceId,
    admin,
    archived,
    session,
    refresh,
}: {
    spaceId: string;
    admin: boolean;
    archived: boolean;
    session: Session;
    refresh: () => void;
}) {
    const [profiles, setProfiles] = useState<AiMember[]>([]);
    const [draft, setDraft] = useState<AiMember | null>(null);
    const [loading, setLoading] = useState(true);
    const [pending, setPending] = useState(false);
    const [error, setError] = useState(false);
    const generation = useRef(0);
    const lock = useRef(false);
    useEffect(() => {
        const current = ++generation.current;
        setLoading(true);
        setDraft(null);
        setError(false);
        void auth<AiMember[]>(`ai-members?spaceId=${encodeURIComponent(spaceId)}`)
            .then(result => {
                if (current === generation.current) setProfiles(result);
            })
            .catch(() => {
                if (current === generation.current) setError(true);
            })
            .finally(() => {
                if (current === generation.current) setLoading(false);
            });
        return () => {
            generation.current++;
        };
    }, [spaceId, admin, archived, session]);
    async function save(profile: AiMember) {
        if (lock.current || !admin || archived || error) return;
        lock.current = true;
        const current = generation.current;
        setPending(true);
        try {
            const saved = await auth<AiMember>('ai-members', { spaceId, profile }, session.csrf);
            if (current !== generation.current) return;
            setProfiles(items => [...items.filter(item => item.id !== saved.id), saved]);
            setDraft(null);
        } catch {
            if (current === generation.current) {
                setError(true);
                setDraft(null);
            }
        } finally {
            lock.current = false;
            setPending(false);
        }
    }
    const editable = admin && !archived && !error && !loading;
    const existing = !!draft && profiles.some(item => item.id === draft.id);
    const readOnly = !admin
        ? ' Only Organization administrators can change them.'
        : archived
          ? ' Restore this Space to change them.'
          : '';
    return (
        <SettingsLayout.Section
            title="AI members"
            description={`Profiles people can assign tasks to in this Space. They never start work on their own.${readOnly}`}
            action={
                editable ? (
                    <div className={styles.end}>
                        <Button
                            variant="bordered"
                            size="sm"
                            isDisabled={pending}
                            onPress={() =>
                                setDraft({ id: `ai_${crypto.randomUUID()}`, name: '', role: '', instructions: '' })
                            }
                        >
                            Create AI member
                        </Button>
                    </div>
                ) : undefined
            }
        >
            {loading ? (
                <Text role="status" color="secondary">
                    Loading AI members…
                </Text>
            ) : error ? (
                <div className={styles.state}>
                    <Text role="alert" color="danger">
                        Couldn’t load or save AI members. Refresh to check your access.
                    </Text>
                    <div>
                        <Button variant="bordered" size="sm" onPress={refresh}>
                            Refresh access
                        </Button>
                    </div>
                </div>
            ) : (
                <SettingsLayout.Card>
                    <div className={styles.list}>
                        <GridList aria-label="Space AI members" renderEmptyState={() => 'No AI members yet'}>
                            {profiles.map(profile => (
                                <GridListItem
                                    key={profile.id}
                                    id={profile.id}
                                    textValue={profile.name}
                                    text={profile.name}
                                    description={profile.role}
                                    endAffix={profile.archived ? <Chip tone="neutral">Archived</Chip> : undefined}
                                    onAction={() => setDraft(profile)}
                                />
                            ))}
                        </GridList>
                    </div>
                </SettingsLayout.Card>
            )}
            {draft && (
                <SettingsLayout.Card>
                    <SettingsLayout.Block className={styles.form}>
                        <Text as="h3" variant="heading-5">
                            {profiles.find(item => item.id === draft.id)?.name ?? 'New AI member'}
                        </Text>
                        {/* Who cannot change a profile reads it as text: there is no field to type in or save. */}
                        {!editable ? (
                            <dl className={styles.details}>
                                <div>
                                    <Text as="dt" variant="sm" color="secondary">
                                        Role
                                    </Text>
                                    <Text as="dd">{draft.role}</Text>
                                </div>
                                <div>
                                    <Text as="dt" variant="sm" color="secondary">
                                        Instructions
                                    </Text>
                                    <Text as="dd" color={draft.instructions ? undefined : 'secondary'}>
                                        {draft.instructions || 'No instructions'}
                                    </Text>
                                </div>
                            </dl>
                        ) : (
                            <>
                                <FormField layout="vertical">
                                    <FormField.Label>Name</FormField.Label>
                                    <Input
                                        type="text"
                                        aria-label="AI member name"
                                        placeholder="Marketing writer"
                                        value={draft.name}
                                        maxLength={100}
                                        isDisabled={pending}
                                        onChange={name => setDraft({ ...draft, name })}
                                    />
                                </FormField>
                                <FormField layout="vertical">
                                    <FormField.Label>Role</FormField.Label>
                                    <FormField.Description>
                                        Shown next to the name in task pickers
                                    </FormField.Description>
                                    <Input
                                        type="text"
                                        aria-label="AI member role"
                                        placeholder="Marketing"
                                        value={draft.role}
                                        maxLength={100}
                                        isDisabled={pending}
                                        onChange={role => setDraft({ ...draft, role })}
                                    />
                                </FormField>
                                <FormField layout="vertical">
                                    <FormField.Label>Instructions</FormField.Label>
                                    <Textarea
                                        aria-label="AI member instructions"
                                        placeholder="How this member works, what to focus on and what to avoid"
                                        value={draft.instructions}
                                        maxLength={16000}
                                        rows={4}
                                        isDisabled={pending}
                                        onChange={instructions => setDraft({ ...draft, instructions })}
                                    />
                                </FormField>
                            </>
                        )}
                        <div className={styles.actions}>
                            {editable && (
                                <Button
                                    color="primary"
                                    isPending={pending}
                                    isDisabled={!draft.name.trim() || !draft.role.trim()}
                                    onPress={() => void save(draft)}
                                >
                                    Save AI member
                                </Button>
                            )}
                            {editable && existing && (
                                <Button
                                    isDisabled={pending}
                                    onPress={() => void save({ ...draft, archived: !draft.archived })}
                                >
                                    {draft.archived ? 'Restore AI member' : 'Archive AI member'}
                                </Button>
                            )}
                            <Button isDisabled={pending} onPress={() => setDraft(null)}>
                                {editable ? 'Cancel' : 'Close'}
                            </Button>
                        </div>
                    </SettingsLayout.Block>
                </SettingsLayout.Card>
            )}
        </SettingsLayout.Section>
    );
}
