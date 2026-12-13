import { Button } from '@clowdy/components/Button';
import { Chip } from '@clowdy/components/Chip';
import { FormField } from '@clowdy/components/FormField';
import { Input } from '@clowdy/components/Input';
import { GridList, GridListItem } from '@clowdy/components/List';
import { Text } from '@clowdy/components/Text';
import { Textarea } from '@clowdy/components/Textarea';
import * as m from '@clowdy/i18n/messages';
import { useEffect, useRef, useState } from 'react';

import { auth, type Session } from '../auth';
import styles from './Administration.module.css';
import { SettingsLayout } from './AdminSettings';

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
        ? m.web_only_organization_administrators_can_change_them()
        : archived
          ? m.web_restore_this_space_to_change_them()
          : '';
    return (
        <SettingsLayout.Section
            title={m.web_ai_members()}
            description={m.web_ai_description({ readOnly })}
            action={
                editable ? (
                    <div className={styles.end}>
                        <Button
                            variant="bordered"
                            size="md"
                            isDisabled={pending}
                            onPress={() =>
                                setDraft({ id: `ai_${crypto.randomUUID()}`, name: '', role: '', instructions: '' })
                            }
                        >
                            {m.web_create_ai_member()}
                        </Button>
                    </div>
                ) : undefined
            }
        >
            {loading ? (
                <Text role="status" color="secondary">
                    {m.web_loading_ai_members()}
                </Text>
            ) : error ? (
                <div className={styles.state}>
                    <Text role="alert" color="danger">
                        {m.web_couldn_t_load_or_save_ai_members_refresh_to_check_your_access()}
                    </Text>
                    <div>
                        <Button variant="bordered" size="md" onPress={refresh}>
                            {m.web_refresh_access()}
                        </Button>
                    </div>
                </div>
            ) : (
                <SettingsLayout.Card>
                    <div className={styles.list}>
                        <GridList
                            aria-label={m.web_space_ai_members()}
                            renderEmptyState={() => m.web_no_ai_members_yet()}
                        >
                            {profiles.map(profile => (
                                <GridListItem
                                    key={profile.id}
                                    id={profile.id}
                                    textValue={profile.name}
                                    text={profile.name}
                                    description={profile.role}
                                    endAffix={
                                        profile.archived ? <Chip tone="neutral">{m.web_archived()}</Chip> : undefined
                                    }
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
                            {profiles.find(item => item.id === draft.id)?.name ?? m.web_new_ai_member()}
                        </Text>
                        {/* Who cannot change a profile reads it as text: there is no field to type in or save. */}
                        {!editable ? (
                            <dl className={styles.details}>
                                <div>
                                    <Text as="dt" variant="sm" color="secondary">
                                        {m.web_role()}
                                    </Text>
                                    <Text as="dd">{draft.role}</Text>
                                </div>
                                <div>
                                    <Text as="dt" variant="sm" color="secondary">
                                        {m.web_instructions()}
                                    </Text>
                                    <Text as="dd" color={draft.instructions ? undefined : 'secondary'}>
                                        {draft.instructions || m.web_no_instructions()}
                                    </Text>
                                </div>
                            </dl>
                        ) : (
                            <>
                                <FormField layout="vertical">
                                    <FormField.Label>{m.web_name()}</FormField.Label>
                                    <Input
                                        type="text"
                                        aria-label={m.web_ai_member_name()}
                                        placeholder={m.web_marketing_writer()}
                                        value={draft.name}
                                        maxLength={100}
                                        isDisabled={pending}
                                        onChange={name => setDraft({ ...draft, name })}
                                    />
                                </FormField>
                                <FormField layout="vertical">
                                    <FormField.Label>{m.web_role()}</FormField.Label>
                                    <FormField.Description>
                                        {m.web_shown_next_to_the_name_in_task_pickers()}
                                    </FormField.Description>
                                    <Input
                                        type="text"
                                        aria-label={m.web_ai_member_role()}
                                        placeholder={m.web_marketing()}
                                        value={draft.role}
                                        maxLength={100}
                                        isDisabled={pending}
                                        onChange={role => setDraft({ ...draft, role })}
                                    />
                                </FormField>
                                <FormField layout="vertical">
                                    <FormField.Label>{m.web_instructions()}</FormField.Label>
                                    <Textarea
                                        aria-label={m.web_ai_member_instructions()}
                                        placeholder={m.web_how_this_member_works_what_to_focus_on_and_what_to_avoid()}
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
                                    {m.web_save_ai_member()}
                                </Button>
                            )}
                            {editable && existing && (
                                <Button
                                    isDisabled={pending}
                                    onPress={() => void save({ ...draft, archived: !draft.archived })}
                                >
                                    {draft.archived ? m.web_restore_ai_member() : m.web_archive_ai_member()}
                                </Button>
                            )}
                            <Button isDisabled={pending} onPress={() => setDraft(null)}>
                                {editable ? m.web_cancel() : m.web_close()}
                            </Button>
                        </div>
                    </SettingsLayout.Block>
                </SettingsLayout.Card>
            )}
        </SettingsLayout.Section>
    );
}
