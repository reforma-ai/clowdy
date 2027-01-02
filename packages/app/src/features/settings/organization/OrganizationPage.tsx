import { Button } from '@clowdy/components/Button';
import { Input } from '@clowdy/components/Input';
import { GridList, GridListItem } from '@clowdy/components/List';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Slot } from '@clowdy/components/Slot';
import { Spinner } from '@clowdy/components/Spinner';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { Close } from '@clowdy/icons/12';
import { ChevronRight } from '@clowdy/icons/14';
import { observer } from 'mobx-react-lite';
import { useRef, useState } from 'react';

import { CardRow } from '../../../shared/CardRow';
import { OrganizationIcon } from '../../../shared/OrganizationIcon';
import { ProjectIcon } from '../../../shared/ProjectIcon';
import { useRootStore } from '../../../stores';
import { keyOf } from '../../backends/sharedSpaceDirectory';
import { dataUrlToBinary } from '../projects/spaceIconCodec';
import { MAX_ICON_SOURCE_BYTES, squareIcon } from '../projects/squareIcon';
import { useDraftField } from '../useDraftField';
import { openCreateOrganizationDialog } from './createOrganization';
import styles from './Organization.module.css';
import { OrganizationDevices } from './OrganizationDevices';
import { OrganizationMcpServers } from './OrganizationMcpServers';
import { OrganizationPeople } from './OrganizationPeople';
import { OrganizationRoles } from './OrganizationRoles';
import { OrganizationServices } from './OrganizationServices';

import type { BackendBrowserOrganization, BackendSpace } from '@clowdy/protocol';
import type { WebAuthBridge } from '../../../bridge/webAuth';
import type { useOrganizationDirectory } from './useDirectory';

/** The pictures an icon can be made of: whatever Chromium shows, an `.ico` and an SVG included. */
const ICON_FILES = 'image/png,image/jpeg,image/webp,image/gif,image/svg+xml,image/x-icon,.ico,.svg';

export const OrganizationPage = observer(function OrganizationPage({
    directory,
}: {
    directory: ReturnType<typeof useOrganizationDirectory>;
}) {
    const root = useRootStore();
    const webAuth = root.webAuth;
    const { data, organization, requestedMissing, error, reload, add, patch } = directory;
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
                    <SettingsLayout.Loading label={m.web_loading_your_organizations()} />
                )}
            </SettingsLayout.Page>
        );
        return openId ? <SettingsLayout.Pane paneKey={openId}>{status}</SettingsLayout.Pane> : status;
    }

    const connection = root.backends?.connectionOfBackend(webAuth.session.backendId);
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
                            {!organization.personal && (
                                <OrganizationGeneralSection
                                    key={`org:${organization.id}`}
                                    webAuth={webAuth}
                                    organization={organization}
                                    connectionId={connection?.id}
                                    isAdmin={isAdmin}
                                    onPatch={patch}
                                    onReload={() => reload(true)}
                                />
                            )}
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
                            <OrganizationRoles
                                key={`roles:${organization.id}`}
                                organization={organization}
                                organizations={data.organizations}
                            />
                            {!organization.personal && (
                                <OrganizationDevices
                                    key={`devices:${organization.id}`}
                                    teamId={organization.id}
                                    organizationName={organization.name}
                                    isAdmin={isAdmin}
                                />
                            )}
                            {!organization.personal && (
                                <OrganizationMcpServers
                                    key={`mcp:${organization.id}`}
                                    teamId={organization.id}
                                    organizationName={organization.name}
                                    isAdmin={isAdmin}
                                    spaces={spaces}
                                />
                            )}
                            {!organization.personal && (
                                <OrganizationServices
                                    key={`services:${organization.id}`}
                                    teamId={organization.id}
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
                                        icon={
                                            <OrganizationIcon
                                                organization={item}
                                                size={20}
                                                connectionId={connection?.id}
                                            />
                                        }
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

const OrganizationGeneralSection = observer(function OrganizationGeneralSection({
    webAuth,
    organization,
    connectionId,
    isAdmin,
    onPatch,
    onReload,
}: {
    webAuth: WebAuthBridge;
    organization: BackendBrowserOrganization;
    connectionId?: string;
    isAdmin: boolean;
    onPatch: (updated: Partial<BackendBrowserOrganization> & { id: string }) => void;
    onReload: () => void;
}) {
    const root = useRootStore();
    const savingName = useRef(false);
    const iconPath = `/v1/organizations/${encodeURIComponent(organization.id)}/icon`;

    const rename = async (name: string): Promise<boolean> => {
        if (savingName.current) return false;
        savingName.current = true;
        try {
            const updated = await webAuth.request<BackendBrowserOrganization>('organizations/update', {
                teamId: organization.id,
                name,
            });
            onPatch({ ...updated, id: organization.id, name: updated?.name ?? name });
            onReload();
            return true;
        } catch (error) {
            if (webAuth.statusOfError?.(error) === 401) webAuth.onAccountChange();
            toast.error({ message: m.org_settings_update_failed() });
            onReload();
            return false;
        } finally {
            savingName.current = false;
        }
    };

    const uploadIcon = async (file: File): Promise<boolean> => {
        if (!connectionId || !root.backends) return false;
        if (file.size > MAX_ICON_SOURCE_BYTES) {
            toast.error({
                message: m.desktop_project_icon_too_large({
                    file: file.name,
                    size: MAX_ICON_SOURCE_BYTES / 1024 / 1024,
                }),
            });
            return false;
        }
        const binary = await squareIcon(file).then(dataUrlToBinary, () => undefined);
        if (!binary) {
            toast.error({ message: m.desktop_couldn_t_read_name_as_a_picture({ name: file.name }) });
            return false;
        }
        try {
            const res = await root.backends.uploadBinary<{ iconUpdatedAt: number }>(
                connectionId,
                'PUT',
                iconPath,
                binary
            );
            onPatch({ id: organization.id, iconUpdatedAt: res?.iconUpdatedAt ?? Date.now() });
            onReload();
            return true;
        } catch (error) {
            if (webAuth.statusOfError?.(error) === 401) webAuth.onAccountChange();
            toast.error({ message: m.org_settings_update_failed() });
            onReload();
            return false;
        }
    };

    const resetIcon = async (): Promise<boolean> => {
        if (!connectionId || !root.backends) return false;
        try {
            await root.backends.request(connectionId, 'DELETE', iconPath);
            root.organizationIcons.clear(connectionId, organization.id);
            onPatch({ id: organization.id, iconUpdatedAt: null });
            onReload();
            return true;
        } catch (error) {
            if (webAuth.statusOfError?.(error) === 401) webAuth.onAccountChange();
            toast.error({ message: m.org_settings_update_failed() });
            onReload();
            return false;
        }
    };

    const { fieldProps } = useDraftField(organization.name, async draft => {
        const name = draft.trim();
        if (!name || name === organization.name) return true;
        return !(await rename(name));
    });

    const canEditIcon = Boolean(isAdmin && connectionId && root.backends);

    return (
        <SettingsLayout.Section title={m.desktop_connections_team()}>
            <SettingsLayout.Card>
                <SettingsLayout.Row
                    title={m.desktop_settings_copy_name()}
                    description={m.org_settings_name_description()}
                    controlWidth={isAdmin ? true : undefined}
                >
                    {isAdmin ? (
                        <Input
                            {...fieldProps}
                            type="text"
                            aria-label={m.web_organization_name()}
                            maxLength={200}
                            size="sm"
                            variant="bordered"
                            className={styles.nameField}
                        >
                            <OrganizationIconField
                                slot="prefix"
                                organization={organization}
                                connectionId={connectionId}
                                onUpload={canEditIcon ? uploadIcon : undefined}
                                onReset={canEditIcon && organization.iconUpdatedAt != null ? resetIcon : undefined}
                            />
                        </Input>
                    ) : (
                        <span className={styles.readOnlyName}>
                            <OrganizationIcon organization={organization} size={20} connectionId={connectionId} />
                            <Text variant="sm" truncate>
                                {organization.name}
                            </Text>
                        </span>
                    )}
                </SettingsLayout.Row>
            </SettingsLayout.Card>
        </SettingsLayout.Section>
    );
});

const OrganizationIconField = observer(function OrganizationIconField({
    organization,
    connectionId,
    slot,
    onUpload,
    onReset,
}: {
    organization: BackendBrowserOrganization;
    connectionId?: string;
    slot?: string;
    onUpload?: (file: File) => Promise<boolean>;
    onReset?: () => Promise<boolean>;
}) {
    const file = useRef<HTMLInputElement>(null);
    const [busy, setBusy] = useState(false);

    const run = async (action: () => Promise<boolean>) => {
        setBusy(true);
        try {
            await action();
        } finally {
            setBusy(false);
        }
    };

    return (
        <span slot={slot} className={styles.iconSlot} onClick={event => event.stopPropagation()}>
            {onUpload && (
                <input
                    ref={file}
                    type="file"
                    accept={ICON_FILES}
                    className={styles.file}
                    aria-label={m.org_settings_icon_file()}
                    onChange={() => {
                        const picked = file.current?.files?.[0];
                        if (!picked || !file.current) return;
                        file.current.value = '';
                        void run(() => onUpload(picked));
                    }}
                />
            )}
            <button
                type="button"
                className={styles.choose}
                aria-label={m.org_settings_choose_icon()}
                disabled={busy || !onUpload}
                onClick={() => file.current?.click()}
            >
                {busy ? (
                    <Spinner size="xs" />
                ) : (
                    <OrganizationIcon organization={organization} size={16} connectionId={connectionId} />
                )}
            </button>
            {onReset && !busy && (
                <button
                    type="button"
                    className={styles.reset}
                    aria-label={m.org_settings_reset_icon()}
                    onClick={event => {
                        event.stopPropagation();
                        void run(onReset);
                    }}
                >
                    <Close width={8} height={8} />
                </button>
            )}
        </span>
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
