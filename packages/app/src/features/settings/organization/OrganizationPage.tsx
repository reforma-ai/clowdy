import { Button } from '@clowdy/components/Button';
import { Chip } from '@clowdy/components/Chip';
import { Input } from '@clowdy/components/Input';
import { ListBoxItem } from '@clowdy/components/List';
import { Select } from '@clowdy/components/Select';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { observer } from 'mobx-react-lite';
import { useEffect, useRef, useState } from 'react';

import { useRootStore } from '../../../stores';
import styles from './Organization.module.css';
import { PeopleTeamContent } from './PeoplePage';
import { useOrganizationDirectory } from './useDirectory';

import type { BackendBrowserOrganization } from '@clowdy/protocol';

/** Settings > Organization: switch/create organizations and manage team members and invitations. */
export const OrganizationPage = observer(function OrganizationPage({
    headerTarget,
}: {
    headerTarget?: HTMLElement | null;
}) {
    const root = useRootStore();
    const webAuth = root.webAuth;
    const { data, organization, requestedMissing, error, reload } = useOrganizationDirectory(webAuth);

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
    const orgSpaces = organization ? data.spaces.filter(space => space.teamId === organization.id) : [];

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
                title={organization ? 'Organization' : m.web_no_organizations_yet()}
                action={
                    webAuth.capabilities.canCreateOrganization ? (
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
                    ) : undefined
                }
            >
                {(data.organizations.length > 0 && organization) || showCreateOrg ? (
                    <SettingsLayout.Card divided>
                        {data.organizations.length > 1 && organization ? (
                            <SettingsLayout.Row title="Organization" controlWidth="16rem">
                                <Select
                                    aria-label="Organization"
                                    selectedKey={organization.id}
                                    items={data.organizations}
                                    onSelectionChange={(key: unknown) => {
                                        if (typeof key === 'string') {
                                            root.ui.setSettingsOrganization(key);
                                            root.setActiveOrganization(key);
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
                        ) : (
                            organization && (
                                <SettingsLayout.Row title={organization.name}>
                                    <Chip tone={admin ? 'accent' : 'neutral'}>
                                        {admin ? m.web_administrator() : m.web_member()}
                                    </Chip>
                                </SettingsLayout.Row>
                            )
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
                <SettingsLayout.Section title={m.web_people()}>
                    {organization.personal ? (
                        <SettingsLayout.EmptyCard
                            label={m.desktop_personal_organization_people_note()}
                            action={
                                webAuth.capabilities.canCreateOrganization ? (
                                    <Button
                                        variant="bordered"
                                        size="sm"
                                        onPress={() => {
                                            setShowCreateOrg(true);
                                            setOrgError('');
                                        }}
                                    >
                                        {m.web_create_organization()}
                                    </Button>
                                ) : undefined
                            }
                        />
                    ) : !admin ? (
                        <SettingsLayout.EmptyCard label={m.web_only_organization_administrators_can_manage_people()} />
                    ) : (
                        <PeopleTeamContent
                            webAuth={webAuth}
                            teamId={organization.id}
                            spaces={orgSpaces}
                            headerTarget={headerTarget ?? null}
                            onUnavailable={() => reload(true)}
                        />
                    )}
                </SettingsLayout.Section>
            )}
        </SettingsLayout.Page>
    );
});
