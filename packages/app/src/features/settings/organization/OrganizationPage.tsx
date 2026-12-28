import { Button } from '@clowdy/components/Button';
import { Chip } from '@clowdy/components/Chip';
import { ListBoxItem } from '@clowdy/components/List';
import { Select } from '@clowdy/components/Select';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { Plus } from '@clowdy/icons/14';
import { observer } from 'mobx-react-lite';
import { createPortal } from 'react-dom';

import { OrganizationIcon } from '../../../shared/OrganizationIcon';
import { ProjectIcon } from '../../../shared/ProjectIcon';
import { useRootStore } from '../../../stores';
import { keyOf } from '../../backends/sharedSpaceDirectory';
import { openCreateOrganizationDialog } from './createOrganization';
import styles from './Organization.module.css';
import { OrganizationPeople } from './OrganizationPeople';
import { useOrganizationDirectory } from './useDirectory';

import type { BackendBrowserOrganization, BackendSpace } from '@clowdy/protocol';

/** Settings > Organization: what one organization is, who is in it and its Spaces. The one it shows is chosen in the header and leaves the window on its own. */
export const OrganizationPage = observer(function OrganizationPage({
    headerTarget,
}: {
    headerTarget?: HTMLElement | null;
}) {
    const root = useRootStore();
    const webAuth = root.webAuth;
    const { data, organization, requestedMissing, error, reload, add } = useOrganizationDirectory(webAuth);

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

    return (
        <SettingsLayout.Page>
            {headerTarget &&
                createPortal(
                    <OrganizationPicker
                        organizations={data.organizations}
                        chosen={organization}
                        onChoose={id => root.ui.setSettingsOrganization(id)}
                        onCreate={create}
                    />,
                    headerTarget
                )}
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
            {organization ? (
                <>
                    <SettingsLayout.Card>
                        <SettingsLayout.Row
                            icon={
                                <span className={styles.mark}>
                                    <OrganizationIcon organization={organization} />
                                </span>
                            }
                            title={
                                <span className={styles.name}>
                                    {organization.name}
                                    {!organization.personal && (
                                        <Chip size="xs" shape="pill" tone={isAdmin ? 'accent' : 'neutral'}>
                                            {isAdmin ? m.web_administrator() : m.web_member()}
                                        </Chip>
                                    )}
                                </span>
                            }
                            description={
                                organization.personal
                                    ? m.desktop_personal_organization_people_note()
                                    : isAdmin
                                      ? undefined
                                      : m.web_only_organization_administrators_can_manage_people()
                            }
                        />
                    </SettingsLayout.Card>
                    {isAdmin && !organization.personal && (
                        <OrganizationPeople
                            key={organization.id}
                            webAuth={webAuth}
                            teamId={organization.id}
                            spaces={spaces}
                            onAccessChange={() => reload(true)}
                        />
                    )}
                    <OrganizationSpaces spaces={spaces} canManage={isAdmin} />
                </>
            ) : (
                <SettingsLayout.EmptyCard
                    label={m.web_ask_an_organization_administrator_for_an_invitation_to_join_your_team()}
                />
            )}
        </SettingsLayout.Page>
    );
});

function OrganizationPicker({
    organizations,
    chosen,
    onChoose,
    onCreate,
}: {
    organizations: readonly BackendBrowserOrganization[];
    chosen: BackendBrowserOrganization | undefined;
    onChoose: (id: string) => void;
    onCreate: (() => void) | undefined;
}) {
    if (organizations.length < 2 || !chosen) {
        return (
            onCreate && (
                <Button variant="bordered" size="sm" onPress={onCreate}>
                    {m.web_create_organization()}
                </Button>
            )
        );
    }

    return (
        <Select
            aria-label={m.web_organization_picker()}
            className={styles.picker}
            popoverClassName={styles.pickerList}
            size="sm"
            placement="bottom end"
            icon={<OrganizationIcon organization={chosen} />}
            valueDisplay="text"
            selectedKey={chosen.id}
            items={organizations}
            onSelectionChange={(key: unknown) => {
                if (typeof key === 'string') onChoose(key);
            }}
            action={onCreate && { text: m.desktop_space_create_organization(), icon: <Plus />, onAction: onCreate }}
        >
            {organization => (
                <ListBoxItem
                    id={organization.id}
                    text={organization.name}
                    textValue={organization.name}
                    icon={<OrganizationIcon organization={organization} />}
                />
            )}
        </Select>
    );
}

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
                <SettingsLayout.EmptyCard label={m.web_this_organization_has_no_spaces_yet()} />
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
