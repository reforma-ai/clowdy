import { ListBoxItem } from '@clowdy/components/List';
import { Select } from '@clowdy/components/Select';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { useState } from 'react';

import { displayError } from '../../shared/i18nDaemon';
import { useRootStore } from '../../stores';

import type { WorktreeStart } from '@clowdy/protocol';

const CHOICES = [
    {
        id: 'checkout',
        get label() {
            return m.desktop_settings_worktree_default_checkout();
        },
    },
    {
        id: 'base',
        get label() {
            return m.desktop_settings_copy_base_branch();
        },
    },
] as const;

export function WorktreeStartRow() {
    const root = useRootStore();
    const [saving, setSaving] = useState(false);

    async function choose(value: WorktreeStart) {
        if (value === root.worktreeStart || saving) return;
        const revision = root.worktreeStartRevision;
        setSaving(true);
        try {
            const result = await root.transport.command({ type: 'settings.setWorktreeStart', value });
            if (result.ok) root.setWorktreeStart(value, revision);
            else toast.error({ message: displayError(result.error) });
        } catch {
            toast.error({ message: m.desktop_settings_worktree_start_save_failed() });
        } finally {
            setSaving(false);
        }
    }

    return (
        <SettingsLayout.Row
            searchId="worktrees.start-from"
            title={m.desktop_settings_copy_start_from()}
            description={m.desktop_settings_extra_branch_for_new_worktrees_including_those_created_by_agents()}
        >
            <Select
                aria-label={m.desktop_settings_copy_start_from()}
                size="sm"
                isDisabled={saving}
                aria-busy={saving || undefined}
                items={CHOICES}
                selectedKey={root.worktreeStart}
                onSelectionChange={(key: unknown) => {
                    if (key === 'checkout' || key === 'base') void choose(key);
                }}
            >
                {choice => <ListBoxItem id={choice.id} text={choice.label} />}
            </Select>
        </SettingsLayout.Row>
    );
}
