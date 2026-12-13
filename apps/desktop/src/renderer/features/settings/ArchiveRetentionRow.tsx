import { ListBoxItem } from '@clowdy/components/List';
import { openConfirmModal } from '@clowdy/components/modals';
import { Select } from '@clowdy/components/Select';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { errorMessage } from '@clowdy/lib';
import { ARCHIVE_RETENTION_DAYS } from '@clowdy/protocol';
import { useEffect, useState } from 'react';

import { useRootStore } from '../../stores';

import type { ArchiveRetention } from '@clowdy/protocol';

const CHOICES: ReadonlyArray<{ id: string; value: ArchiveRetention; label: string }> = [
    {
        id: 'never',
        value: 'never',
        get label() {
            return m.desktop_settings_copy_never();
        },
    },
    ...ARCHIVE_RETENTION_DAYS.map(days => ({ id: String(days), value: days, label: `After ${days} days` })),
];

/** What the confirmation says: how many chats the new choice deletes right away, that their age is the time since they were archived, and that the deletion is for good. */
function deletionNotice(chats: number, days: number): string {
    return `${chats} ${chats === 1 ? 'chat has' : 'chats have'} been archived for more than ${days} days. ${
        chats === 1 ? 'It' : 'They'
    } will be deleted for good with ${chats === 1 ? 'its' : 'their'} files, and this cannot be undone. Worktrees and branches stay.`;
}

/**
 * Settings > Chat > Archived chats, the row "Delete archived chats": when the daemon deletes archived chats for good. The daemon owns the choice and sweeps by it, so the select
 * shows what it reports. Never saves at once. Any other choice first asks the daemon how many chats it would delete now: none saves at once, some ask the person first.
 * It is a row only: `ChatPage` puts it in the Archived chats card.
 */
export function ArchiveRetentionRow() {
    const { transport } = useRootStore();
    const [value, setValue] = useState<ArchiveRetention>();
    /** What the daemon stored is no choice it knows: it deletes nothing, shows Never, and the next choice replaces it. */
    const [unreadable, setUnreadable] = useState(false);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState(false);

    useEffect(() => {
        let cancelled = false;
        void transport.getArchiveRetention().then(
            settings => {
                if (cancelled) return;
                setValue(settings.value);
                setUnreadable(settings.unreadable === true);
            },
            () => {
                if (!cancelled) setError(true);
            }
        );
        return () => {
            cancelled = true;
        };
    }, [transport]);

    /** Stores the choice and shows the one the daemon answers with. Throws when the daemon refuses. */
    async function save(next: ArchiveRetention) {
        setBusy(true);
        try {
            setValue((await transport.setArchiveRetention(next)).value);
            setUnreadable(false);
        } finally {
            setBusy(false);
        }
    }

    async function choose(next: ArchiveRetention) {
        if (next === value || busy) return;

        let chats = 0;
        if (next !== 'never') {
            setBusy(true);
            try {
                chats = (await transport.previewArchiveRetention(next)).chats;
            } catch (failure) {
                toast.error({ title: "Couldn't check the archive", message: errorMessage(failure) });
                return;
            } finally {
                setBusy(false);
            }
        }

        if (next !== 'never' && chats > 0) {
            openConfirmModal({
                title: `Delete archived chats after ${next} days?`,
                message: deletionNotice(chats, next),
                confirmLabel: `Delete ${chats} ${chats === 1 ? 'chat' : 'chats'}`,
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
            toast.error({ title: "Couldn't save the setting", message: errorMessage(failure) });
        }
    }

    return (
        <SettingsLayout.Row
            title={m.desktop_settings_extra_delete_archived_chats()}
            description={
                error
                    ? "Couldn't load this setting"
                    : unreadable
                      ? 'The saved choice could not be read, so no chat is deleted. Pick a choice to replace it.'
                      : 'Archived chats and their files are deleted for good, but worktrees and branches stay'
            }
        >
            <Select
                size="sm"
                isDisabled={value === undefined || busy}
                items={CHOICES}
                selectedKey={value === undefined ? null : String(value)}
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
