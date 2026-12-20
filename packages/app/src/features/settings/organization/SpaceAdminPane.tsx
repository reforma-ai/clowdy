import { Button } from '@clowdy/components/Button';
import { Chip } from '@clowdy/components/Chip';
import { ConfirmButton } from '@clowdy/components/ConfirmButton';
import { CopyButton } from '@clowdy/components/CopyButton';
import { Input } from '@clowdy/components/Input';
import { ListBoxItem } from '@clowdy/components/List';
import { openConfirmModal } from '@clowdy/components/modals';
import { Select } from '@clowdy/components/Select';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Spinner } from '@clowdy/components/Spinner';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { observer } from 'mobx-react-lite';
import { useEffect, useRef, useState } from 'react';

import { ProjectIcon } from '../../../shared/ProjectIcon';
import { useOptionalRootStore } from '../../../stores';
import { backends } from '../../backends/backendsStore';
import { isConnected } from '../../backends/backendsView';
import { keyOf } from '../../backends/sharedSpaceDirectory';
import { dataUrlToBinary } from '../projects/spaceIconCodec';
import { MAX_ICON_SOURCE_BYTES, squareIcon } from '../projects/squareIcon';
import { AiProfilesSection } from './AiProfilesSection';
import styles from './Organization.module.css';

import type { BackendBrowserOrganization, BackendSpace } from '@clowdy/protocol';
import type { WebAuthBridge } from '../../../bridge/webAuth';

const ICON_FILES = 'image/png,image/jpeg,image/webp,image/gif,image/svg+xml,image/x-icon,.ico,.svg';

/** Settings sub-pane (or Space detail section) for managing a Cloud Space's name, icon, organization, archive status, and AI members. */
export const SpaceAdminPane = observer(function SpaceAdminPane({
    webAuth,
    space,
    admin,
    organizations = [],
    connectionId,
    onRefresh,
    onRenamed,
    wrapPage = true,
}: {
    webAuth: WebAuthBridge;
    space: BackendSpace;
    admin: boolean;
    organizations?: readonly BackendBrowserOrganization[];
    connectionId?: string;
    onRefresh: (syncSpaces?: boolean) => void;
    onRenamed?: (name: string) => void;
    wrapPage?: boolean;
}) {
    const root = useOptionalRootStore();
    const [name, setName] = useState(space.name);
    const [pending, setPending] = useState(false);
    const [uploadingIcon, setUploadingIcon] = useState(false);
    const [error, setError] = useState('');
    const fileInput = useRef<HTMLInputElement>(null);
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

    async function update(
        change: { name?: string; archived?: boolean; targetTeamId?: string },
        opts?: { rethrow?: boolean }
    ) {
        if (lock.current) return;
        lock.current = true;
        const generation = epoch.current;
        setPending(true);
        setError('');
        try {
            await webAuth.request('spaces/update', { teamId: space.teamId, spaceId: space.id, ...change });
            if (generation !== epoch.current) return;
            if (change.name) {
                onRenamed?.(change.name);
                if (root?.ui.settingsProjectId) {
                    root.ui.setSettingsProject(root.ui.settingsProjectId, change.name);
                }
            }
            onRefresh(true);
            void root?.refreshSharedSpaces(true);
        } catch (cause) {
            if (webAuth.statusOfError?.(cause) === 401) webAuth.onAccountChange();
            if (generation !== epoch.current) return;
            const message = m.web_the_space_changed_or_your_access_was_removed_refresh_before_editing();
            if (opts?.rethrow) throw new Error(message);
            setError(message);
        } finally {
            lock.current = false;
            if (generation === epoch.current) setPending(false);
        }
    }

    const backendStore = root?.backends ?? backends;
    const iconConnection =
        (connectionId ? backendStore.connectionOf(connectionId) : undefined) ??
        backendStore.connectionOfBackend(webAuth.session.backendId);
    const canManageIcon = Boolean(admin && !space.personal && iconConnection && isConnected(iconConnection));
    const sharedChoice = root?.sharedSpaces.find(choice => choice.space.id === space.id);
    const previewProject =
        sharedChoice && root
            ? root.sharedProject(sharedChoice)
            : {
                  id: iconConnection ? keyOf({ connection: iconConnection, space }) : space.id,
                  name: space.name,
                  ...(space.personal && { personal: true }),
                  folders: [],
                  taskPrefix: '',
                  settings: {},
                  createdAt: 0,
                  position: 0,
              };

    async function pickIcon(picked: File) {
        if (!iconConnection || uploadingIcon) return;
        if (picked.size > MAX_ICON_SOURCE_BYTES) {
            toast.error({
                message: m.desktop_project_icon_too_large({
                    file: picked.name,
                    size: MAX_ICON_SOURCE_BYTES / 1024 / 1024,
                }),
            });
            return;
        }
        setUploadingIcon(true);
        try {
            const dataUrl = await squareIcon(picked);
            const binary = dataUrlToBinary(dataUrl);
            if (!binary) throw new Error('Invalid image');
            await backendStore.uploadBinary(
                iconConnection.id,
                'PUT',
                `/v1/spaces/${encodeURIComponent(space.id)}/icon`,
                binary
            );
            onRefresh(true);
            void root?.refreshSharedSpaces(true);
        } catch {
            toast.error({ message: m.desktop_couldn_t_read_name_as_a_picture({ name: picked.name }) });
        } finally {
            setUploadingIcon(false);
        }
    }

    async function clearIcon() {
        if (!iconConnection || uploadingIcon) return;
        setUploadingIcon(true);
        try {
            await backendStore.request(iconConnection.id, 'DELETE', `/v1/spaces/${encodeURIComponent(space.id)}/icon`);
            onRefresh(true);
            void root?.refreshSharedSpaces(true);
        } catch {
            toast.error({ message: m.web_the_space_changed_or_your_access_was_removed_refresh_before_editing() });
        } finally {
            setUploadingIcon(false);
        }
    }

    const archived = !!space.archivedAt;
    const renamed = name.trim() && name.trim() !== space.name;
    const adminOrganizations = organizations.filter(org => org.role === 'admin');
    const currentOrg = organizations.find(org => org.id === space.teamId);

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
                    {canManageIcon && (
                        <SettingsLayout.Row title={m.desktop_settings_copy_space_icon_file()}>
                            <div className={styles.inlineActions}>
                                <input
                                    ref={fileInput}
                                    type="file"
                                    accept={ICON_FILES}
                                    hidden
                                    aria-label={m.desktop_settings_copy_space_icon_file()}
                                    onChange={() => {
                                        const picked = fileInput.current?.files?.[0];
                                        if (!picked || !fileInput.current) return;
                                        fileInput.current.value = '';
                                        void pickIcon(picked);
                                    }}
                                />
                                {uploadingIcon ? (
                                    <Spinner size="xs" />
                                ) : (
                                    <ProjectIcon project={previewProject} size={20} />
                                )}
                                <Button
                                    variant="bordered"
                                    size="sm"
                                    isDisabled={pending || uploadingIcon}
                                    onPress={() => fileInput.current?.click()}
                                >
                                    {m.desktop_settings_copy_choose_icon()}
                                </Button>
                                {space.iconUpdatedAt != null && (
                                    <Button
                                        variant="ghost"
                                        size="sm"
                                        isDisabled={pending || uploadingIcon}
                                        onPress={() => void clearIcon()}
                                    >
                                        {m.desktop_settings_copy_reset_icon()}
                                    </Button>
                                )}
                            </div>
                        </SettingsLayout.Row>
                    )}
                    {admin && !space.personal && adminOrganizations.length >= 2 && (
                        <SettingsLayout.Row
                            title="Organization"
                            description="Move this Space and its board to another Organization you administer"
                            controlWidth="16rem"
                        >
                            <Select
                                aria-label="Organization"
                                selectedKey={space.teamId}
                                items={adminOrganizations}
                                isDisabled={pending}
                                onSelectionChange={(key: unknown) => {
                                    if (typeof key !== 'string' || key === space.teamId) return;
                                    const targetOrg = adminOrganizations.find(org => org.id === key);
                                    if (!targetOrg) return;
                                    openConfirmModal({
                                        title: `Move "${space.name}" to ${targetOrg.name}?`,
                                        message: `Members of ${currentOrg ? currentOrg.name : 'the current Organization'} who do not belong to ${targetOrg.name} will lose access, and their machines will disconnect from this Space. Existing tasks and history move with it.`,
                                        confirmLabel: 'Move Space',
                                        destructive: true,
                                        errorIn: 'dialog',
                                        onConfirm: async () => {
                                            await update({ targetTeamId: key }, { rethrow: true });
                                        },
                                    });
                                }}
                            >
                                {org => (
                                    <ListBoxItem id={org.id} textValue={org.name}>
                                        {org.name}
                                    </ListBoxItem>
                                )}
                            </Select>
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
});
