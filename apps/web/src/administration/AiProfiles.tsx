import { Box } from '@clowdy/components/Box';
import { Button } from '@clowdy/components/Button';
import { Input } from '@clowdy/components/Input';
import { GridList, GridListItem } from '@clowdy/components/List';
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
    return (
        <Box gap="md">
            <Text as="h3" variant="heading-5">
                AI members
            </Text>
            <Text color="secondary">Profiles belong to this Space and do not start work automatically</Text>
            {loading && <Text role="status">Loading AI members…</Text>}
            {error ? (
                <Box gap="md">
                    <Text role="alert">Couldn’t load or save AI members. Refresh to check your access</Text>
                    <Button onPress={refresh}>Refresh access</Button>
                </Box>
            ) : (
                !loading && (
                    <>
                        <GridList
                            style={{ overflow: 'clip' }}
                            aria-label="Space AI members"
                            renderEmptyState={() => 'No AI members yet'}
                        >
                            {profiles.map(profile => (
                                <GridListItem
                                    key={profile.id}
                                    id={profile.id}
                                    textValue={profile.name}
                                    text={`${profile.name}${profile.archived ? ' (Archived)' : ''}`}
                                    description={profile.role}
                                    onAction={() => setDraft(profile)}
                                />
                            ))}
                        </GridList>
                        {editable && (
                            <Button
                                isDisabled={pending}
                                onPress={() =>
                                    setDraft({ id: `ai_${crypto.randomUUID()}`, name: '', role: '', instructions: '' })
                                }
                            >
                                Create AI member
                            </Button>
                        )}
                        {draft && (
                            <Box gap="md" className={styles.form}>
                                <Input
                                    type="text"
                                    aria-label="AI member name"
                                    value={draft.name}
                                    maxLength={100}
                                    isDisabled={!editable || pending}
                                    onChange={name => setDraft({ ...draft, name })}
                                />
                                <Input
                                    type="text"
                                    aria-label="AI member role"
                                    value={draft.role}
                                    maxLength={100}
                                    isDisabled={!editable || pending}
                                    onChange={role => setDraft({ ...draft, role })}
                                />
                                <Textarea
                                    aria-label="AI member instructions"
                                    value={draft.instructions}
                                    maxLength={16000}
                                    isDisabled={!editable || pending}
                                    onChange={instructions => setDraft({ ...draft, instructions })}
                                />
                                <div className={styles.actions}>
                                    {editable && (
                                        <Button
                                            isPending={pending}
                                            isDisabled={!draft.name.trim() || !draft.role.trim()}
                                            onPress={() => void save(draft)}
                                        >
                                            Save AI member
                                        </Button>
                                    )}
                                    {editable && profiles.some(item => item.id === draft.id) && (
                                        <Button
                                            isDisabled={pending}
                                            onPress={() => void save({ ...draft, archived: !draft.archived })}
                                        >
                                            {draft.archived ? 'Restore AI member' : 'Archive AI member'}
                                        </Button>
                                    )}
                                    <Button isDisabled={pending} onPress={() => setDraft(null)}>
                                        Close profile
                                    </Button>
                                </div>
                            </Box>
                        )}
                    </>
                )
            )}
        </Box>
    );
}
