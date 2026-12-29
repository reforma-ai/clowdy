import { Button } from '@clowdy/components/Button';
import { GridList, GridListItem } from '@clowdy/components/List';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Slot } from '@clowdy/components/Slot';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { ChevronRight } from '@clowdy/icons/14';
import { observer } from 'mobx-react-lite';

import { CardRow } from '../../../shared/CardRow';
import { OrganizationIcon } from '../../../shared/OrganizationIcon';
import { ProjectIcon } from '../../../shared/ProjectIcon';
import { useRootStore } from '../../../stores';
import { keyOf } from '../../backends/sharedSpaceDirectory';
import { openCreateOrganizationDialog } from './createOrganization';
import styles from './Organization.module.css';
import { OrganizationDevices } from './OrganizationDevices';
import { OrganizationPeople } from './OrganizationPeople';

import type { BackendSpace } from '@clowdy/protocol';
import type { useOrganizationDirectory } from './useDirectory';

export const OrganizationPage = observer(function OrganizationPage({
    directory,
}: {
    directory: ReturnType<typeof useOrganizationDirectory>;
}) {
    const root = useRootStore();
    const webAuth = root.webAuth;
    const { data, organization, requestedMissing, error, reload, add } = directory;
    const openId = root.ui.settingsOrganizationId ?? undefined;

    if (!webAuth) return null;

    if (!data) {
        const status = (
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
        return openId ? <SettingsLayout.Pane paneKey={openId}>{status}</SettingsLayout.Pane> : status;
    }

    const isAdmin = organization?.role === 'admin';
    const spaces = organization ? data.spaces.filter(space => space.teamId === organization.id) : [];
    const create = webAuth.capabilities.canCreateOrganization
        ? () =>
              openCreateOrganizationDialog(root, created => {
                  add(created);
                  root.ui.setSettingsOrganization(created.id);
                  reload();
              })
        : undefined;

    const loadError = error && (
        <Text role="alert" color="danger">
            {error}
        </Text>
    );
    return (
        <>
            <SettingsLayout.Pane paneKey={openId}>
                <SettingsLayout.Page>
                    {loadError}
                    {requestedMissing && (
                        <Text role="alert" color="danger">
                            {m.web_you_no_longer_have_access_to_this_organization()}
                        </Text>
                    )}
                    {organization && (
                        <>
                            {isAdmin && !organization.personal ? (
                                <OrganizationPeople
                                    key={organization.id}
                                    webAuth={webAuth}
                                    teamId={organization.id}
                                    spaces={spaces}
                                    onAccessChange={() => reload(true)}
                                />
                            ) : (
                                <SettingsLayout.Section title={m.web_people()}>
                                    <SettingsLayout.EmptyCard
                                        label={
                                            organization.personal
                                                ? m.desktop_personal_organization_people_note()
                                                : m.web_only_organization_administrators_can_manage_people()
                                        }
                                    />
                                </SettingsLayout.Section>
                            )}
                            <OrganizationSpaces spaces={spaces} canManage={isAdmin} />
                            {!organization.personal && (
                                <OrganizationDevices
                                    key={`devices:${organization.id}`}
                                    teamId={organization.id}
                                    organizationName={organization.name}
                                    isAdmin={isAdmin}
                                />
                            )}
                        </>
                    )}
                </SettingsLayout.Page>
            </SettingsLayout.Pane>
            <SettingsLayout.Page>
                {!openId && loadError}
                {data.organizations.length ? (
                    <GridList
                        aria-label={m.web_organizations()}
                        className={styles.organizationList}
                        items={data.organizations}
                    >
                        {item => (
                            <GridListItem
                                id={item.id}
                                textValue={item.name}
                                onAction={() => root.ui.setSettingsOrganization(item.id)}
                            >
                                <Slot as="div" slot="label">
                                    <CardRow
                                        icon={<OrganizationIcon organization={item} size={20} />}
                                        title={
                                            <Text variant="md" weight="medium" truncate>
                                                {item.name}
                                            </Text>
                                        }
                                        trailing={<ChevronRight aria-hidden />}
                                    />
                                </Slot>
                            </GridListItem>
                        )}
                    </GridList>
                ) : (
                    <SettingsLayout.EmptyCard
                        label={m.web_ask_an_organization_administrator_for_an_invitation_to_join_your_team()}
                    />
                )}
                {create && (
                    <div>
                        <Button variant="filled" color="contrast" size="sm" onPress={create}>
                            {m.web_create_organization()}
                        </Button>
                    </div>
                )}
            </SettingsLayout.Page>
        </>
    );
});

const OrganizationSpaces = observer(function OrganizationSpaces({
    spaces,
    canManage,
}: {
    spaces: readonly BackendSpace[];
    canManage: boolean;
}) {
    const root = useRootStore();
    const connection = root.webAuth && root.backends?.connectionOfBackend(root.webAuth.session.backendId);

    return (
        <SettingsLayout.Section title={m.desktop_conversation_spaces()}>
            {spaces.length === 0 ? (
                <SettingsLayout.EmptyCard
                    label={m.web_this_organization_has_no_spaces_yet()}
                    description={canManage && m.web_create_a_space_or_move_one_here()}
                    action={
                        canManage && (
                            <Button
                                variant="filled"
                                color="contrast"
                                size="sm"
                                onPress={() => root.ui.showSettingsPage('projects')}
                            >
                                {m.web_go_to_spaces()}
                            </Button>
                        )
                    }
                />
            ) : (
                <SettingsLayout.Card as="ul" aria-label={m.desktop_conversation_spaces()}>
                    {spaces.map(space => {
                        const choice = connection && { connection, space };
                        const label = canManage ? m.web_manage() : m.web_view();
                        return (
                            <SettingsLayout.Row
                                key={space.id}
                                as="li"
                                icon={
                                    choice && (
                                        <span className={styles.mark}>
                                            <ProjectIcon project={root.sharedProject(choice)} size={20} />
                                        </span>
                                    )
                                }
                                title={space.name}
                            >
                                {choice && (
                                    <Button
                                        variant="bordered"
                                        size="sm"
                                        aria-label={`${label} ${space.name}`}
                                        onPress={() => root.ui.openProjectSettings(keyOf(choice), space.name)}
                                    >
                                        {label}
                                    </Button>
                                )}
                            </SettingsLayout.Row>
                        );
                    })}
                </SettingsLayout.Card>
            )}
        </SettingsLayout.Section>
    );
});
