import { ListBoxItem } from '@clowdy/components/List';
import { Select } from '@clowdy/components/Select';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { Trash } from '@clowdy/icons/14';
import { observer } from 'mobx-react-lite';
import { useEffect } from 'react';

import { useRootStore } from '../../stores';
import { useTargetTransport } from '../../stores/daemonScope';
import { devicePreferences } from '../../stores/devicePreferences';
import { worktreeCleanupOf } from '../changes/worktreeCleanup';
import { settingReadError } from './settingReadError';

import type { WorktreeCleanupDelay } from '@clowdy/protocol';

const CHOICES: ReadonlyArray<{ id: WorktreeCleanupDelay; label: string }> = [
    {
        id: 'off',
        get label() {
            return m.desktop_settings_worktree_cleanup_off();
        },
    },
    {
        id: '1h',
        get label() {
            return m.desktop_settings_worktree_cleanup_1h();
        },
    },
    {
        id: '12h',
        get label() {
            return m.desktop_settings_worktree_cleanup_12h();
        },
    },
    {
        id: '1d',
        get label() {
            return m.desktop_settings_worktree_cleanup_1d();
        },
    },
    {
        id: '3d',
        get label() {
            return m.desktop_settings_worktree_cleanup_3d();
        },
    },
    {
        id: '7d',
        get label() {
            return m.desktop_settings_worktree_cleanup_7d();
        },
    },
];

/** How long idle, merged Clowdy worktrees wait before the daemon cleans them up automatically. */
export const WorktreeCleanupRow = observer(function WorktreeCleanupRow() {
    const root = useRootStore();
    const transport = useTargetTransport();
    const session = root.sessionForTransport(transport);
    const cleanup = worktreeCleanupOf(transport, session);

    const { delivered } = devicePreferences;
    useEffect(() => {
        void cleanup.read();
    }, [cleanup, delivered]);

    async function choose(delay: WorktreeCleanupDelay) {
        if (delay === cleanup.delay || cleanup.saving || cleanup.unsupported) return;
        try {
            await cleanup.save(delay);
            if (!cleanup.unsupported && cleanup.delay !== undefined) {
                devicePreferences.choose('worktreeCleanupDelay', cleanup.delay, session);
            }
        } catch (error) {
            toast.error({ message: settingReadError(error, m.desktop_settings_worktree_cleanup_save_failed()) });
        }
    }

    return (
        <SettingsLayout.Row
            searchId="worktrees.auto-cleanup"
            icon={<Trash size={16} />}
            title={m.desktop_settings_worktree_cleanup()}
            description={
                cleanup.unsupported
                    ? m.desktop_daemon_update_device_required()
                    : cleanup.delay === undefined && cleanup.error
                      ? settingReadError(cleanup.error, m.desktop_settings_worktree_cleanup_read_failed())
                      : m.desktop_settings_worktree_cleanup_description()
            }
        >
            <Select
                aria-label={m.desktop_settings_worktree_cleanup()}
                size="sm"
                placement="bottom end"
                isDisabled={cleanup.saving || cleanup.unsupported || cleanup.delay === undefined}
                aria-busy={cleanup.saving || undefined}
                items={CHOICES}
                selectedKey={cleanup.delay ?? null}
                placeholder=""
                onSelectionChange={(key: unknown) => {
                    const choice = CHOICES.find(option => option.id === key);
                    if (choice) void choose(choice.id);
                }}
            >
                {choice => <ListBoxItem id={choice.id} text={choice.label} />}
            </Select>
        </SettingsLayout.Row>
    );
});
