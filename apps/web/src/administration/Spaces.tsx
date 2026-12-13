import { Button } from '@clowdy/components/Button';
import { Chip } from '@clowdy/components/Chip';
import { ConfirmButton } from '@clowdy/components/ConfirmButton';
import { Input } from '@clowdy/components/Input';
import { GridList, GridListItem } from '@clowdy/components/List';
import { Switch } from '@clowdy/components/Switch';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { useEffect, useRef, useState } from 'react';

import { auth, type Session } from '../auth';
import styles from './Administration.module.css';
import { SettingsLayout } from './AdminSettings';
import { AiProfiles } from './AiProfiles';
import { Policy } from './Policy';

import type { BackendSpace } from '@clowdy/protocol';

export function Spaces({
    teamId,
    spaces,
    admin,
    session,
    open,
    refresh,
}: {
    teamId: string;
    spaces: BackendSpace[];
    admin: boolean;
    session: Session;
    open: (id: string) => void;
    refresh: () => void;
}) {
    const [name, setName] = useState('');
    const [archived, setArchived] = useState(false);
    const [pending, setPending] = useState(false);
    const [error, setError] = useState('');
    const lock = useRef(false);
    const alive = useRef(true);
    useEffect(() => {
        alive.current = true;
        return () => {
            alive.current = false;
        };
    }, []);
    async function create() {
        if (!name.trim() || lock.current) return;
        lock.current = true;
        setPending(true);
        setError('');
        try {
            const space = await auth<BackendSpace>('spaces', { teamId, name: name.trim() }, session.csrf);
            if (!alive.current) return;
            open(space.id);
            refresh();
        } catch {
            if (!alive.current) return;
            setError(m.web_couldn_t_create_the_space_refresh_to_check_your_access());
        } finally {
            lock.current = false;
            if (alive.current) setPending(false);
        }
    }
    const shown = spaces.filter(space => space.teamId === teamId && !!space.archivedAt === archived);
    return (
        <SettingsLayout.Page>
            <SettingsLayout.Section
                title={archived ? m.web_archived() : m.web_active()}
                description={admin ? undefined : m.web_the_spaces_you_can_open_in_this_organization()}
                action={
                    <div className={styles.end}>
                        <Switch isSelected={archived} onChange={setArchived}>
                            {m.web_show_archived()}
                        </Switch>
                    </div>
                }
            >
                <SettingsLayout.Card>
                    <div className={styles.list}>
                        <GridList
                            aria-label={archived ? m.web_archived_spaces() : 'Spaces'}
                            keyboardNavigationBehavior="tab"
                            renderEmptyState={() => (archived ? m.web_no_archived_spaces() : m.web_no_spaces_yet())}
                        >
                            {shown.map(space => (
                                <GridListItem
                                    key={space.id}
                                    id={space.id}
                                    textValue={space.name}
                                    text={space.name}
                                    endAffix={
                                        <Button variant="bordered" size="md" onPress={() => open(space.id)}>
                                            {admin ? m.web_manage() : m.web_view()}
                                        </Button>
                                    }
                                />
                            ))}
                        </GridList>
                    </div>
                </SettingsLayout.Card>
            </SettingsLayout.Section>
            {admin && (
                <SettingsLayout.Section
                    title={m.web_new_space()}
                    description={m.web_a_shared_space_for_this_organization_members_open_it_in_clowdy_without_a_local_folder()}
                >
                    <SettingsLayout.Card>
                        <SettingsLayout.Block>
                            <form
                                className={styles.inline}
                                onSubmit={event => {
                                    event.preventDefault();
                                    void create();
                                }}
                            >
                                <Input
                                    type="text"
                                    aria-label={m.web_new_space_name()}
                                    placeholder={m.web_space_name()}
                                    value={name}
                                    onChange={setName}
                                    maxLength={200}
                                    isDisabled={pending}
                                />
                                <Button type="submit" color="primary" isPending={pending} isDisabled={!name.trim()}>
                                    {m.web_create_space()}
                                </Button>
                            </form>
                            {error && (
                                <Text role="alert" color="danger" variant="sm">
                                    {error}
                                </Text>
                            )}
                        </SettingsLayout.Block>
                    </SettingsLayout.Card>
                </SettingsLayout.Section>
            )}
        </SettingsLayout.Page>
    );
}

export function SpacePage({
    space,
    admin,
    session,
    refresh,
}: {
    space: BackendSpace;
    admin: boolean;
    session: Session;
    refresh: () => void;
}) {
    const [name, setName] = useState(space.name);
    const [pending, setPending] = useState(false);
    const [error, setError] = useState('');
    const lock = useRef(false);
    const alive = useRef(true);
    useEffect(() => {
        alive.current = true;
        return () => {
            alive.current = false;
        };
    }, []);
    async function update(change: { name?: string; archived?: boolean }) {
        if (lock.current) return;
        lock.current = true;
        setPending(true);
        try {
            await auth('spaces/update', { teamId: space.teamId, spaceId: space.id, ...change }, session.csrf);
            if (alive.current) refresh();
        } catch {
            if (!alive.current) return;
            setError(m.web_the_space_changed_or_your_access_was_removed_refresh_before_editing());
        } finally {
            lock.current = false;
            if (alive.current) setPending(false);
        }
    }
    const archived = !!space.archivedAt;
    const renamed = name.trim() && name.trim() !== space.name;
    if (error)
        return (
            <div className={styles.state}>
                <Text role="alert" color="danger">
                    {error}
                </Text>
                <div>
                    <Button variant="bordered" size="md" onPress={refresh}>
                        {m.web_refresh_access()}
                    </Button>
                </div>
            </div>
        );
    return (
        <SettingsLayout.Page>
            <SettingsLayout.Section
                title="Space"
                aside={archived ? <Chip tone="neutral">{m.web_archived()}</Chip> : undefined}
                description={
                    archived ? m.web_history_is_kept_new_work_is_paused_until_the_space_is_restored() : undefined
                }
            >
                <SettingsLayout.Card divided>
                    {admin && (
                        <SettingsLayout.Row title={m.web_name()} controlWidth="20rem">
                            <form
                                className={styles.inline}
                                onSubmit={event => {
                                    event.preventDefault();
                                    if (renamed) void update({ name: name.trim() });
                                }}
                            >
                                <Input
                                    type="text"
                                    aria-label={m.web_space_name()}
                                    value={name}
                                    onChange={setName}
                                    maxLength={200}
                                    isDisabled={pending}
                                />
                                <Button type="submit" variant="bordered" isDisabled={pending || !renamed}>
                                    {m.web_rename()}
                                </Button>
                            </form>
                        </SettingsLayout.Row>
                    )}
                    {admin &&
                        (archived ? (
                            <SettingsLayout.Row
                                title={m.web_restore_space()}
                                description={m.web_bring_it_back_to_clowdy_with_its_history_and_access()}
                            >
                                <Button
                                    variant="bordered"
                                    size="md"
                                    isPending={pending}
                                    onPress={() => void update({ archived: false })}
                                >
                                    {m.web_restore_space()}
                                </Button>
                            </SettingsLayout.Row>
                        ) : (
                            <SettingsLayout.Row
                                title={m.web_archive_space()}
                                description={m.web_hide_it_in_clowdy_and_stop_new_work_history_and_access_stay_and_an_administrator_can_restore_it()}
                            >
                                <ConfirmButton
                                    variant="bordered"
                                    size="md"
                                    confirmVariant="filled"
                                    confirmColor="danger"
                                    confirmLabel={m.web_confirm_archive_space()}
                                    isDisabled={pending}
                                    onConfirm={() => update({ archived: true })}
                                >
                                    {m.web_archive_space()}
                                </ConfirmButton>
                            </SettingsLayout.Row>
                        ))}
                    <SettingsLayout.Row
                        title={m.web_space_id()}
                        description={m.web_for_the_server_command_line_and_support()}
                    >
                        <Text variant="code" className={styles.link}>
                            {space.id}
                        </Text>
                    </SettingsLayout.Row>
                </SettingsLayout.Card>
            </SettingsLayout.Section>
            <AiProfiles
                key={space.id}
                spaceId={space.id}
                admin={admin}
                archived={archived}
                session={session}
                refresh={refresh}
            />
            <Policy
                key={`${space.id}:${space.archivedAt}`}
                spaceId={space.id}
                admin={admin}
                archived={archived}
                session={session}
                unavailable={refresh}
            />
        </SettingsLayout.Page>
    );
}
