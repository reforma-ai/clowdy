import { Button } from '@clowdy/components/Button';
import { Chip } from '@clowdy/components/Chip';
import { ConfirmButton } from '@clowdy/components/ConfirmButton';
import { CopyButton } from '@clowdy/components/CopyButton';
import { Input } from '@clowdy/components/Input';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { useEffect, useRef, useState } from 'react';

import { AiProfilesSection } from './AiProfilesSection';
import styles from './Organization.module.css';

import type { BackendSpace } from '@clowdy/protocol';
import type { WebAuthBridge } from '../../../bridge/webAuth';

/** Settings sub-pane (or Space detail section) for managing a Cloud Space's name, archive status, and AI members. */
export function SpaceAdminPane({
    webAuth,
    space,
    admin,
    onRefresh,
    onRenamed,
    wrapPage = true,
}: {
    webAuth: WebAuthBridge;
    space: BackendSpace;
    admin: boolean;
    onRefresh: (syncSpaces?: boolean) => void;
    onRenamed?: (name: string) => void;
    wrapPage?: boolean;
}) {
    const [name, setName] = useState(space.name);
    const [pending, setPending] = useState(false);
    const [error, setError] = useState('');
    const lock = useRef(false);
    const epoch = useRef(0);

    useEffect(() => {
        setName(space.name);
        setError('');
    }, [space.id, space.name]);

    useEffect(() => {
        const generation = ++epoch.current;
        setPending(false);
        return () => {
            if (epoch.current === generation) ++epoch.current;
        };
    }, [space.id]);

    async function update(change: { name?: string; archived?: boolean }) {
        if (lock.current) return;
        lock.current = true;
        const generation = epoch.current;
        setPending(true);
        setError('');
        try {
            await webAuth.request('spaces/update', { teamId: space.teamId, spaceId: space.id, ...change });
            if (generation !== epoch.current) return;
            if (change.name) onRenamed?.(change.name);
            onRefresh(true);
        } catch (cause) {
            if (webAuth.statusOfError?.(cause) === 401) webAuth.onAccountChange();
            if (generation !== epoch.current) return;
            setError(m.web_the_space_changed_or_your_access_was_removed_refresh_before_editing());
        } finally {
            lock.current = false;
            if (generation === epoch.current) setPending(false);
        }
    }

    const archived = !!space.archivedAt;
    const renamed = name.trim() && name.trim() !== space.name;

    if (error) {
        const failure = (
            <div className={styles.state}>
                <Text role="alert" color="danger">
                    {error}
                </Text>
                <Button variant="bordered" size="sm" onPress={() => onRefresh(true)}>
                    {m.web_refresh_access()}
                </Button>
            </div>
        );
        return wrapPage ? <SettingsLayout.Page>{failure}</SettingsLayout.Page> : failure;
    }

    const content = (
        <>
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
                                className={styles.inlineForm}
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
                                <Button type="submit" variant="bordered" size="sm" isDisabled={pending || !renamed}>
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
                                    size="sm"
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
                                    size="sm"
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
                        <div className={styles.inlineActions}>
                            <Text variant="code" className={styles.codeValue}>
                                {space.id}
                            </Text>
                            <CopyButton value={space.id} variant="bordered" size="sm" aria-label={m.web_space_id()} />
                        </div>
                    </SettingsLayout.Row>
                </SettingsLayout.Card>
            </SettingsLayout.Section>
            <AiProfilesSection
                key={space.id}
                webAuth={webAuth}
                spaceId={space.id}
                admin={admin}
                archived={archived}
                onRefresh={() => onRefresh(true)}
            />
        </>
    );

    return wrapPage ? <SettingsLayout.Page>{content}</SettingsLayout.Page> : content;
}
