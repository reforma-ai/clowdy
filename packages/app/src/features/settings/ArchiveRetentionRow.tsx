import { ListBoxItem } from '@clowdy/components/List';
import { openConfirmModal } from '@clowdy/components/modals';
import { Select } from '@clowdy/components/Select';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { Trash } from '@clowdy/icons/14';
import { errorMessage } from '@clowdy/lib';
import { ARCHIVE_RETENTION_DAYS } from '@clowdy/protocol';
import { useEffect, useState } from 'react';

import { useRootStore } from '../../stores';
import { useTargetTransport } from '../../stores/daemonScope';
import { devicePreferences } from '../../stores/devicePreferences';
import { settingReadError } from './settingReadError';

import type { ArchiveRetention } from '@clowdy/protocol';

const CHOICES: ReadonlyArray<{ id: string; value: ArchiveRetention; label: string }> = [
    {
        id: 'never',
        value: 'never',
        get label() {
            return m.desktop_settings_copy_never();
        },
    },
    ...ARCHIVE_RETENTION_DAYS.map(days => ({
        id: String(days),
        value: days,
        get label() {
            return m.desktop_settings_archive_retention_days({ days });
        },
    })),
];

/** What the confirmation says: how many chats the new choice deletes right away, that their age is the time since they were archived, and that the deletion is for good. */
function deletionNotice(chats: number, days: number): string {
    return m.desktop_settings_archive_delete_notice({ count: chats, days });
}

/**
 * Settings > Chat, the row "Delete archived chats" of the chosen device: when its daemon deletes archived chats for good. The daemon owns the choice and sweeps by it, so the select
 * shows what it reports. Never saves at once. Any other choice first asks the daemon how many chats it would delete now: none saves at once, some ask the person first.
 * It is a row only: `ChatPage` puts it among the device settings.
 */
export function ArchiveRetentionRow() {
    const root = useRootStore();
    const transport = useTargetTransport();
    const [value, setValue] = useState<ArchiveRetention>();
    /** What the daemon stored is no choice it knows: it deletes nothing, shows Never, and the next choice replaces it. */
    const [unreadable, setUnreadable] = useState(false);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string>();

    // The account's choice can reach the device while the row is shown.
    const { delivered } = devicePreferences;
    useEffect(() => {
        let cancelled = false;
        void transport.getArchiveRetention().then(
            settings => {
                if (cancelled) return;
                setValue(settings.value);
                setUnreadable(settings.unreadable === true);
            },
            failure => {
                if (!cancelled) setError(settingReadError(failure, m.desktop_settings_archive_setting_load_failed()));
            }
        );
        return () => {
            cancelled = true;
        };
    }, [transport, delivered]);

    /** Stores the choice and shows the one the daemon answers with. Throws when the daemon refuses. */
    async function save(next: ArchiveRetention) {
        setBusy(true);
        try {
            const saved = (await transport.setArchiveRetention(next)).value;
            setValue(saved);
            devicePreferences.choose('archiveRetention', saved, root.sessionForTransport(transport));
            setUnreadable(false);
        } finally {
            setBusy(false);
        }
    }

    /** The choice goes to the person's other devices too, so what it deletes there counts. One that cannot say takes the choice all the same. */
    async function chatsOfOthers(next: ArchiveRetention): Promise<number> {
        if (!devicePreferences.isShared) return 0;
        const session = root.sessionForTransport(transport);
        const counts = await Promise.all(
            root.ownSessions
                .filter(other => other !== session)
                .map(other =>
                    other.gatedTransport.previewArchiveRetention(next).then(
                        ({ chats }) => chats,
                        () => 0
                    )
                )
        );
        return counts.reduce((sum, count) => sum + count, 0);
    }

    async function choose(next: ArchiveRetention) {
        if (next === value || busy) return;

        let chats = 0;
        if (next !== 'never') {
            setBusy(true);
            try {
                chats = (await transport.previewArchiveRetention(next)).chats + (await chatsOfOthers(next));
            } catch (failure) {
                toast.error({ title: m.desktop_settings_archive_preview_failed(), message: errorMessage(failure) });
                return;
            } finally {
                setBusy(false);
            }
        }

        if (next !== 'never' && chats > 0) {
            openConfirmModal({
                title: m.desktop_settings_archive_retention_title({ days: next }),
                message: deletionNotice(chats, next),
                confirmLabel: m.desktop_settings_archive_delete_count({ count: chats }),
                destructive: true,
                initialFocus: 'cancel',
                // A refusal is the dialog's to toast: it stays open, so the person can try again or cancel.
                onConfirm: () => save(next),
            });
            return;
        }

        try {
            await save(next);
        } catch (failure) {
            toast.error({ title: m.desktop_settings_archive_setting_save_failed(), message: errorMessage(failure) });
        }
    }

    return (
        <SettingsLayout.Row
            searchId="chat.archive-retention"
            icon={<Trash size={16} />}
            title={m.desktop_settings_extra_delete_archived_chats()}
            description={
                error ??
                (unreadable
                    ? m.desktop_settings_archive_unreadable_option()
                    : devicePreferences.isShared
                      ? m.desktop_settings_archive_retention_shared_desc()
                      : m.desktop_settings_archive_retention_desc())
            }
        >
            <Select
                size="sm"
                isDisabled={value === undefined || busy}
                items={CHOICES}
                selectedKey={value === undefined ? null : String(value)}
                placeholder=""
                onSelectionChange={(key: unknown) => {
                    const choice = CHOICES.find(option => option.id === key);
                    if (choice) void choose(choice.value);
                }}
            >
                {option => <ListBoxItem id={option.id} text={option.label} />}
            </Select>
        </SettingsLayout.Row>
    );
}
