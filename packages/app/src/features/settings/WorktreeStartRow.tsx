import { ListBoxItem } from '@clowdy/components/List';
import { Select } from '@clowdy/components/Select';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { WorktreeFolder } from '@clowdy/icons/14';
import { observer } from 'mobx-react-lite';
import { useState } from 'react';

import { displayError } from '../../shared/i18nDaemon';
import { useRootStore } from '../../stores';
import { daemonCommand, daemonWorktreeStart, useTargetTransport } from '../../stores/daemonScope';
import { devicePreferences } from '../../stores/devicePreferences';
import styles from './WorktreeStartRow.module.css';

import type { WorktreeStart } from '@clowdy/protocol';

const CHOICES = [
    {
        id: 'checkout',
        get label() {
            return m.desktop_settings_worktree_default_checkout();
        },
        get description() {
            return m.desktop_settings_worktree_start_checkout_description();
        },
    },
    {
        id: 'base',
        get label() {
            return m.desktop_default_branch();
        },
        get description() {
            return m.desktop_settings_worktree_start_base_description();
        },
    },
] as const;

/** The branch the chosen device starts its new worktrees from. */
export const WorktreeStartRow = observer(function WorktreeStartRow() {
    const root = useRootStore();
    const transport = useTargetTransport();
    const start = daemonWorktreeStart(root, transport);
    const [saving, setSaving] = useState(false);

    async function choose(value: WorktreeStart) {
        if (value === start || saving) return;
        const session = root.sessionForTransport(transport);
        const revision = session?.worktreeStartRevision;
        setSaving(true);
        try {
            const result = await daemonCommand(root, transport, { type: 'settings.setWorktreeStart', value });
            if (result.ok) {
                session?.setWorktreeStart(value, revision);
                devicePreferences.choose('worktreeStart', value, session);
            } else toast.error({ message: displayError(result.error) });
        } catch {
            toast.error({ message: m.desktop_settings_worktree_start_save_failed() });
        } finally {
            setSaving(false);
        }
    }

    return (
        <SettingsLayout.Row
            searchId="worktrees.start-from"
            icon={<WorktreeFolder size={16} />}
            title={m.desktop_settings_copy_start_from()}
            description={m.desktop_settings_extra_branch_for_new_worktrees_including_those_created_by_agents()}
        >
            <Select
                aria-label={m.desktop_settings_copy_start_from()}
                size="sm"
                placement="bottom end"
                popoverClassName={styles.selectPopover}
                valueDisplay="text"
                isDisabled={saving}
                aria-busy={saving || undefined}
                items={CHOICES}
                selectedKey={start}
                onSelectionChange={(key: unknown) => {
                    if (key === 'checkout' || key === 'base') void choose(key);
                }}
            >
                {choice => (
                    <ListBoxItem id={choice.id} text={choice.label} stacked>
                        <Text slot="label">{choice.label}</Text>
                        <Text slot="description" className={styles.optionDescription}>
                            {choice.description}
                        </Text>
                    </ListBoxItem>
                )}
            </Select>
        </SettingsLayout.Row>
    );
});
