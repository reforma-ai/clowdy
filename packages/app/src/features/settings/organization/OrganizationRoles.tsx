import { Button } from '@clowdy/components/Button';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { removedRoles } from '@clowdy/protocol';
import { observer } from 'mobx-react-lite';

import { PlaceTransportProvider } from '../../../daemon/usePlaceTransport';
import { RoleList } from '../roles/RoleList';
import { MachineHeaderSelect, useSettingsDevice } from '../SettingsDaemonScope';
import { openCopyRolesDialog } from './CopyRolesDialog';
import styles from './Organization.module.css';
import { useOrganizationRoles } from './useOrganizationRoles';

import type { BackendBrowserOrganization, DelegationRoleProfile } from '@clowdy/protocol';

/** The AI roles every device uses in the Spaces of an Organization. Its administrators change them, its members read them. */
export const OrganizationRoles = observer(function OrganizationRoles({
    organization,
    organizations,
}: {
    organization: BackendBrowserOrganization;
    /** The Organizations of the account. Roles are copied from those the person administers. */
    organizations: readonly BackendBrowserOrganization[];
}) {
    const { list, status, load, save, read, current } = useOrganizationRoles(organization.id);
    // The models of the roles have their names from a device. The roles are there without one.
    const device = useSettingsDevice();
    const canEdit = list?.canEdit === true;
    const sources = organizations.filter(({ id, role }) => id !== organization.id && role === 'admin');

    // The server is older than the roles of an Organization, so its devices still use their own.
    if (status === 'unknown') return null;

    const change = async (next: (roles: readonly DelegationRoleProfile[]) => DelegationRoleProfile[]) => {
        const problem = await save(next);
        if (problem) toast.error({ message: problem });
        return !problem;
    };

    const saveRole = ({ models, ...fields }: DelegationRoleProfile) => {
        const role = { ...fields, ...(models?.length && { models }) };
        return change(roles =>
            roles.some(({ id }) => id === role.id)
                ? roles.map(item => (item.id === role.id ? role : item))
                : [...roles, role]
        );
    };

    const copy = () =>
        openCopyRolesDialog({
            organization,
            sources,
            roles: current,
            read: async id => (await read(id)).roles,
            onCopy: copied =>
                save(roles => [
                    ...roles.map(role => copied.find(({ id }) => id === role.id) ?? role),
                    ...copied.filter(({ id }) => !roles.some(role => role.id === id)),
                ]),
        });

    return (
        <SettingsLayout.Section
            title={m.org_roles_title()}
            description={
                organization.personal
                    ? m.org_roles_description_personal()
                    : !list || canEdit
                      ? m.org_roles_description({ organization: organization.name })
                      : m.org_roles_description_member({ organization: organization.name })
            }
        >
            {list ? (
                <PlaceTransportProvider value={device.transport ?? null}>
                    <RoleList
                        roles={list.roles}
                        modelsDevice={<MachineHeaderSelect />}
                        hasNoDevice={device.status === 'none' || device.status === 'failed'}
                        modelsNote={m.org_roles_models_note()}
                        canBeAssigned
                        {...(canEdit && {
                            onSave: saveRole,
                            onRemove: id => change(roles => roles.filter(role => role.id !== id)),
                            onRestore: removedRoles(list.roles).length
                                ? () => void change(roles => [...roles, ...removedRoles(roles)])
                                : undefined,
                            actions: sources.length > 0 && (
                                <Button size="sm" onPress={copy}>
                                    {m.org_roles_copy()}
                                </Button>
                            ),
                        })}
                    />
                </PlaceTransportProvider>
            ) : status === 'failed' ? (
                <div className={styles.state}>
                    <Text role="alert" color="danger">
                        {m.org_roles_load_failed()}
                    </Text>
                    <Button variant="bordered" size="sm" onPress={() => void load()}>
                        {m.common_retry()}
                    </Button>
                </div>
            ) : (
                <SettingsLayout.Loading />
            )}
        </SettingsLayout.Section>
    );
});
