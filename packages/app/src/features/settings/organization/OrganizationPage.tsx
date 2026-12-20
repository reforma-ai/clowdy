import { Button } from '@clowdy/components/Button';
import { Input } from '@clowdy/components/Input';
import { GridList, GridListItem, ListBoxItem } from '@clowdy/components/List';
import { Select } from '@clowdy/components/Select';
import { SettingsLayout, useSettingsLayout } from '@clowdy/components/SettingsLayout';
import { Switch } from '@clowdy/components/Switch';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { observer } from 'mobx-react-lite';
import { useEffect, useRef, useState } from 'react';

import { useRootStore } from '../../../stores';
import styles from './Organization.module.css';
import { SpaceAdminPane } from './SpaceAdminPane';
import { useOrganizationDirectory } from './useDirectory';

import type { BackendBrowserOrganization, BackendSpace } from '@clowdy/protocol';
import type { WebAuthBridge } from '../../../bridge/webAuth';

/** Settings > Organization: switch/create organizations and manage active or archived Cloud Spaces. */
export const OrganizationPage = observer(function OrganizationPage() {
    const root = useRootStore();
    const webAuth = root.webAuth;
    const { push, pop, rename, reset, stack } = useSettingsLayout();
    const { data, organization, requestedMissing, error, refreshing, reload } = useOrganizationDirectory(webAuth);

    const [spaceName, setSpaceName] = useState('');
    const [archived, setArchived] = useState(false);
    const [creatingSpace, setCreatingSpace] = useState(false);
    const [spaceError, setSpaceError] = useState('');

    const [orgName, setOrgName] = useState('');
    const [showCreateOrg, setShowCreateOrg] = useState(false);
    const [creatingOrg, setCreatingOrg] = useState(false);
    const [orgError, setOrgError] = useState('');

    const alive = useRef(true);
    useEffect(() => {
        alive.current = true;
        return () => {
            alive.current = false;
        };
    }, []);

    const spaceId = stack.at(-1)?.id;
    const selectedSpace =
        spaceId && organization
            ? data?.spaces.find(item => item.id === spaceId && item.teamId === organization.id)
            : undefined;

    useEffect(() => {
        const targetSpaceId = root.ui.settingsOrganizationSpaceId;
        if (!data || !organization || !targetSpaceId) return;
        const match = data.spaces.find(item => item.id === targetSpaceId && item.teamId === organization.id);
        root.ui.setSettingsOrganizationSpace(null);
        if (!match) return;
        if (stack.length === 1 && stack[0]?.id === match.id) {
            rename(match.id, match.name);
            return;
        }
        if (stack.length > 0) reset();
        push({ id: match.id, label: match.name });
    }, [data, organization, root.ui, root.ui.settingsOrganizationSpaceId, push, rename, reset, stack]);

    useEffect(() => {
        if (!refreshing && !error && data && spaceId && !selectedSpace && !root.ui.settingsOrganizationSpaceId) {
            reset();
        }
    }, [refreshing, error, data, spaceId, selectedSpace, root.ui.settingsOrganizationSpaceId, reset]);

    if (!webAuth) return null;

    if (!data) {
        return (
            <SettingsLayout.Page>
                {error ? (
                    <div className={styles.state}>
                        <Text role="alert" color="danger">
                            {error}
                        </Text>
                        <Button variant="bordered" size="sm" onPress={() => reload()}>
                            {m.web_try_again()}
                        </Button>
                    </div>
                ) : (
                    <Text role="status" color="secondary">
                        {m.web_loading_your_organizations()}
                    </Text>
                )}
            </SettingsLayout.Page>
        );
    }

    const admin = organization?.role === 'admin';
    const visibleSpaces = organization
        ? data.spaces.filter(space => space.teamId === organization.id && !!space.archivedAt === archived)
        : [];

    async function createSpace() {
        if (!webAuth || !organization || !spaceName.trim() || creatingSpace) return;
        setCreatingSpace(true);
        setSpaceError('');
        try {
            const created = await webAuth.request<BackendSpace>('spaces', {
                teamId: organization.id,
                name: spaceName.trim(),
            });
            if (!alive.current) return;
            setSpaceName('');
            reload(true);
            push({ id: created.id, label: created.name });
        } catch (cause) {
            if (webAuth.statusOfError?.(cause) === 401) webAuth.onAccountChange();
            if (!alive.current) return;
            setSpaceError(m.web_couldn_t_create_the_space_refresh_to_check_your_access());
        } finally {
            if (alive.current) setCreatingSpace(false);
        }
    }

    async function createOrganization() {
        if (!webAuth || !orgName.trim() || creatingOrg) return;
        setCreatingOrg(true);
        setOrgError('');
        try {
            const created = await webAuth.request<BackendBrowserOrganization>('organizations', {
                name: orgName.trim(),
            });
            if (!alive.current) return;
            setOrgName('');
            setShowCreateOrg(false);
            root.ui.setSettingsOrganization(created.id);
            reload(true);
        } catch (cause) {
            if (webAuth.statusOfError?.(cause) === 401) webAuth.onAccountChange();
            if (!alive.current) return;
            setOrgError(cause instanceof Error ? cause.message : m.web_couldn_t_create_the_organization());
        } finally {
            if (alive.current) setCreatingOrg(false);
        }
    }

    return (
        <>
            <SettingsLayout.Pane paneKey={selectedSpace?.id}>
                {selectedSpace && (
                    <SpaceAdminPane
                        webAuth={webAuth}
                        space={selectedSpace}
                        admin={admin}
                        onRefresh={reload}
                        onRenamed={next => rename(selectedSpace.id, next)}
                    />
                )}
            </SettingsLayout.Pane>
            <SettingsLayout.Page>
                {error && (
                    <Text role="alert" color="danger">
                        {error}
                    </Text>
                )}
                {requestedMissing && (
                    <Text role="alert" color="danger">
                        {m.web_you_no_longer_have_access_to_this_organization()}
                    </Text>
                )}

                <SettingsLayout.Section
                    title={organization ? organization.name : m.web_no_organizations_yet()}
                    action={
                        <div className={styles.inlineActions}>
                            <Button variant="bordered" size="sm" onPress={() => reload(true)}>
                                {m.web_refresh()}
                            </Button>
                            {webAuth.capabilities.canCreateOrganization && (
                                <Button
                                    variant="bordered"
                                    size="sm"
                                    onPress={() => {
                                        setShowCreateOrg(!showCreateOrg);
                                        setOrgError('');
                                    }}
                                >
                                    {m.web_create_organization()}
                                </Button>
                            )}
                        </div>
                    }
                >
                    {(data.organizations.length > 0 && organization) || showCreateOrg ? (
                        <SettingsLayout.Card divided>
                            {data.organizations.length > 0 && organization && (
                                <SettingsLayout.Row
                                    title={m.web_organization_label({ name: organization.name })}
                                    controlWidth="16rem"
                                >
                                    <Select
                                        aria-label={m.web_organization_label({ name: organization.name })}
                                        selectedKey={organization.id}
                                        items={data.organizations}
                                        onSelectionChange={(key: unknown) => {
                                            if (typeof key === 'string') {
                                                if (stack.length > 0) pop();
                                                root.ui.setSettingsOrganization(key);
                                            }
                                        }}
                                    >
                                        {item => (
                                            <ListBoxItem id={item.id} textValue={item.name}>
                                                {item.name}
                                            </ListBoxItem>
                                        )}
                                    </Select>
                                </SettingsLayout.Row>
                            )}
                            {showCreateOrg && (
                                <SettingsLayout.Block className={styles.stack}>
                                    {orgError && (
                                        <Text role="alert" color="danger">
                                            {orgError}
                                        </Text>
                                    )}
                                    <form
                                        className={styles.inlineForm}
                                        onSubmit={event => {
                                            event.preventDefault();
                                            void createOrganization();
                                        }}
                                    >
                                        <Input
                                            type="text"
                                            aria-label={m.web_organization_name()}
                                            placeholder={m.web_organization_name()}
                                            value={orgName}
                                            onChange={setOrgName}
                                            isRequired
                                            maxLength={200}
                                            isDisabled={creatingOrg}
                                        />
                                        <Button
                                            type="submit"
                                            color="primary"
                                            isPending={creatingOrg}
                                            isDisabled={!orgName.trim()}
                                        >
                                            {m.web_create_organization()}
                                        </Button>
                                    </form>
                                </SettingsLayout.Block>
                            )}
                        </SettingsLayout.Card>
                    ) : (
                        <SettingsLayout.EmptyCard
                            label={m.web_ask_an_organization_administrator_for_an_invitation_to_join_your_team()}
                        />
                    )}
                </SettingsLayout.Section>

                {organization && (
                    <>
                        <SettingsLayout.Section
                            title={archived ? m.web_archived() : m.web_active()}
                            description={admin ? undefined : m.web_the_spaces_you_can_open_in_this_organization()}
                            action={
                                <Switch isSelected={archived} onChange={setArchived}>
                                    {m.web_show_archived()}
                                </Switch>
                            }
                        >
                            <SettingsLayout.Card>
                                <div className={styles.list}>
                                    <GridList
                                        aria-label={archived ? m.web_archived_spaces() : 'Spaces'}
                                        keyboardNavigationBehavior="tab"
                                        renderEmptyState={() =>
                                            archived ? m.web_no_archived_spaces() : m.web_no_spaces_yet()
                                        }
                                    >
                                        {visibleSpaces.map(space => (
                                            <GridListItem
                                                key={space.id}
                                                id={space.id}
                                                textValue={space.name}
                                                text={space.name}
                                                endAffix={
                                                    <Button
                                                        variant="bordered"
                                                        size="sm"
                                                        onPress={() => push({ id: space.id, label: space.name })}
                                                    >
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
                                    <SettingsLayout.Block className={styles.stack}>
                                        <form
                                            className={styles.inlineForm}
                                            onSubmit={event => {
                                                event.preventDefault();
                                                void createSpace();
                                            }}
                                        >
                                            <Input
                                                type="text"
                                                aria-label={m.web_new_space_name()}
                                                placeholder={m.web_space_name()}
                                                value={spaceName}
                                                onChange={setSpaceName}
                                                maxLength={200}
                                                isDisabled={creatingSpace}
                                            />
                                            <Button
                                                type="submit"
                                                color="primary"
                                                isPending={creatingSpace}
                                                isDisabled={!spaceName.trim()}
                                            >
                                                {m.web_create_space()}
                                            </Button>
                                        </form>
                                        {spaceError && (
                                            <Text role="alert" color="danger" variant="sm">
                                                {spaceError}
                                            </Text>
                                        )}
                                    </SettingsLayout.Block>
                                </SettingsLayout.Card>
                            </SettingsLayout.Section>
                        )}
                    </>
                )}
            </SettingsLayout.Page>
        </>
    );
});
