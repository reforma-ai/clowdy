import { ListBoxItem } from '@clowdy/components/List';
import { openConfirmModal } from '@clowdy/components/modals';
import { Select } from '@clowdy/components/Select';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { toast } from '@clowdy/components/Toast';
import { formatDateTime, getLocale } from '@clowdy/i18n';
import * as m from '@clowdy/i18n/messages';
import { errorMessage, formatFileSize } from '@clowdy/lib';
import { TASK_RETENTION_DAYS } from '@clowdy/protocol';
import { observer } from 'mobx-react-lite';
import { useEffect, useState } from 'react';

import { backends } from './backendsStore';

import type {
    BackendTaskAttachmentUsage,
    BackendTaskRetentionPolicy,
    BackendTaskRetentionPreview,
    BackendTaskRetentionSettings,
} from '@clowdy/protocol';

const periods = (['never', ...TASK_RETENTION_DAYS] as const).map(value => ({ id: String(value), value }));
const GiB = 1024 ** 3;

function formatStorage(bytes: number): string {
    const locale = getLocale();
    if (bytes < GiB) return formatFileSize(bytes).replace('.0 ', ' ');
    const amount = new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(bytes / GiB);
    return m.desktop_settings_task_storage_gib({ amount });
}

export const SpaceTaskStorage = observer(function SpaceTaskStorage({ projectId }: { projectId: string }) {
    const link = backends.linkOf(projectId);
    const connection = link && backends.connectionOfBackend(link.backendId);
    if (!link || !connection || !backends.bridge || !backends.connected.includes(connection)) return null;
    return (
        <TaskStorageSettings
            key={JSON.stringify([connection.id, connection.user?.id, link.spaceId])}
            connectionId={connection.id}
            spaceId={link.spaceId}
        />
    );
});

export function TaskStorageSettings({ connectionId, spaceId }: { connectionId: string; spaceId: string }) {
    const base = `/v1/spaces/${encodeURIComponent(spaceId)}`;
    const [settings, setSettings] = useState<BackendTaskRetentionSettings>();
    const [usage, setUsage] = useState<BackendTaskAttachmentUsage>();
    const [unavailable, setUnavailable] = useState(false);
    const [busy, setBusy] = useState(false);

    useEffect(() => {
        let active = true;
        void backends.request<BackendTaskRetentionSettings>(connectionId, 'GET', `${base}/task-retention`).then(
            result => {
                if (active) setSettings(result);
            },
            () => {
                if (active) setUnavailable(true);
            }
        );
        void backends.request<BackendTaskAttachmentUsage>(connectionId, 'GET', `${base}/task-attachment-usage`).then(
            result => {
                if (active) setUsage(result);
            },
            () => undefined
        );
        return () => {
            active = false;
        };
    }, [base, connectionId]);

    async function save(current: BackendTaskRetentionSettings, next: BackendTaskRetentionPolicy) {
        setBusy(true);
        try {
            setSettings(
                await backends.request<BackendTaskRetentionSettings>(connectionId, 'PUT', `${base}/task-retention`, {
                    ...next,
                    revision: current.revision,
                })
            );
        } finally {
            setBusy(false);
        }
    }

    async function choose(field: keyof BackendTaskRetentionPolicy, key: unknown) {
        const value = periods.find(period => period.id === key)?.value;
        if (!settings?.canEdit || busy || value === undefined || value === settings[field]) return;
        const next = {
            archiveAfterDays: settings.archiveAfterDays,
            deleteAfterDays: settings.deleteAfterDays,
            [field]: value,
        };
        if (field === 'deleteAfterDays' && value !== 'never') {
            setBusy(true);
            try {
                const preview = await backends.request<BackendTaskRetentionPreview>(
                    connectionId,
                    'POST',
                    `${base}/task-retention/preview`,
                    { deleteAfterDays: value }
                );
                const date =
                    preview.firstDeletionAt === null
                        ? null
                        : formatDateTime(preview.firstDeletionAt, { dateStyle: 'medium' });
                openConfirmModal({
                    title: m.desktop_settings_task_retention_confirm_title(),
                    message: date
                        ? m.desktop_settings_task_retention_confirm_existing({ count: preview.count, date })
                        : m.desktop_settings_task_retention_confirm_empty(),
                    confirmLabel: m.desktop_settings_task_retention_confirm_action(),
                    destructive: true,
                    initialFocus: 'cancel',
                    onConfirm: () => save(settings, next),
                });
            } catch (failure) {
                toast.error({ title: m.desktop_settings_archive_preview_failed(), message: errorMessage(failure) });
            } finally {
                setBusy(false);
            }
            return;
        }
        try {
            await save(settings, next);
        } catch (failure) {
            toast.error({ title: m.desktop_settings_archive_setting_save_failed(), message: errorMessage(failure) });
        }
    }

    function periodControl(field: keyof BackendTaskRetentionPolicy, label: string) {
        const selected = settings?.[field];
        return (
            <Select
                aria-label={label}
                size="sm"
                placeholder=""
                isDisabled={!settings?.canEdit || busy}
                items={periods}
                selectedKey={selected === undefined ? null : String(selected)}
                onSelectionChange={(key: unknown) => void choose(field, key)}
            >
                {({ id, value }) => {
                    const text =
                        value === 'never'
                            ? m.desktop_settings_copy_never()
                            : m.desktop_settings_archive_retention_days({ days: value });
                    return <ListBoxItem id={id} text={text} />;
                }}
            </Select>
        );
    }

    const archiveTitle = m.desktop_settings_task_retention_archive();
    const deleteTitle = m.desktop_settings_task_retention_delete();
    return (
        <SettingsLayout.Section title={m.desktop_settings_task_retention_title()}>
            <SettingsLayout.Card divided>
                <SettingsLayout.Row
                    title={archiveTitle}
                    description={
                        unavailable
                            ? m.desktop_settings_archive_setting_load_failed()
                            : m.desktop_settings_task_retention_archive_detail()
                    }
                >
                    {periodControl('archiveAfterDays', archiveTitle)}
                </SettingsLayout.Row>
                <SettingsLayout.Row title={deleteTitle} description={m.desktop_settings_task_retention_delete_detail()}>
                    {periodControl('deleteAfterDays', deleteTitle)}
                </SettingsLayout.Row>
                {usage && usage.limitBytes !== null && (
                    <SettingsLayout.Row
                        title={m.desktop_settings_task_storage_title()}
                        description={m.desktop_settings_task_storage_usage({
                            used: formatStorage(usage.usedBytes),
                            limit: formatStorage(usage.limitBytes),
                        })}
                    />
                )}
                {usage?.text && (
                    <SettingsLayout.Row
                        title={m.desktop_settings_text_storage_title()}
                        description={m.desktop_settings_task_storage_usage({
                            used: formatStorage(usage.text.usedBytes),
                            limit: formatStorage(usage.text.limitBytes),
                        })}
                    />
                )}
            </SettingsLayout.Card>
        </SettingsLayout.Section>
    );
}
