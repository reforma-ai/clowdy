import { Button } from '@clowdy/components/Button';
import { ListBoxItem } from '@clowdy/components/List';
import { Select } from '@clowdy/components/Select';
import { Separator } from '@clowdy/components/Separator';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Switch } from '@clowdy/components/Switch';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { AiStar, BoltBordered, CollapseAll, CommitPush, EyeOff, Lock, Oclock, Tag, Wrap } from '@clowdy/icons/14';
import { commitMessageAgent, writesCommitMessages } from '@clowdy/protocol';
import { reaction } from 'mobx';
import { observer } from 'mobx-react-lite';
import { useEffect, useRef, useState } from 'react';

import { displayError, i18nDaemon } from '../../shared/i18nDaemon';
import { useAgents, useRootStore } from '../../stores';
import { daemonCommand, useTargetTransport } from '../../stores/daemonScope';
import { devicePreferences } from '../../stores/devicePreferences';
import { gitAutoSyncOf } from '../changes/gitAutoSync';
import { gitSmartModeOf } from '../changes/gitSmartMode';
import {
    currentPullRequestAttribution,
    savePullRequestAttribution,
    sourceControlPreferences,
} from '../changes/sourceControlPreferences';
import { CommitAuthorRow } from './commitAuthor/CommitAuthorRow';
import { GitHubSection } from './github/GitHubSection';
import { GitLabSection } from './gitlab/GitLabSection';
import { isUsableProvider } from './providers/providerView';
import { SettingsDaemonScope, selectedSettingsDevice, selectedSettingsTransport } from './SettingsDaemonScope';
import { settingReadError } from './settingReadError';
import { WorktreeCleanupRow } from './WorktreeCleanupRow';
import { WorktreeDefaultsCard } from './WorktreeDefaultsCard';
import { WorktreeStartRow } from './WorktreeStartRow';

import type { CommitMessageProvider, GitAutoUpdateInterval } from '@clowdy/protocol';

const AUTO_UPDATE_INTERVAL_OPTIONS: ReadonlyArray<{ id: GitAutoUpdateInterval; label: string }> = [
    {
        id: 'off',
        get label() {
            return m.desktop_git_auto_update_off();
        },
    },
    {
        id: '15m',
        get label() {
            return m.desktop_git_auto_update_15m();
        },
    },
    {
        id: '30m',
        get label() {
            return m.desktop_git_auto_update_30m();
        },
    },
    {
        id: '1h',
        get label() {
            return m.desktop_git_auto_update_1h();
        },
    },
    {
        id: '4h',
        get label() {
            return m.desktop_git_auto_update_4h();
        },
    },
    {
        id: '24h',
        get label() {
            return m.desktop_git_auto_update_24h();
        },
    },
];

/** What the daemon of the chosen device keeps: its sign-ins, how it writes commits, and where it starts worktrees. */
const DeviceSourceControl = observer(function DeviceSourceControl() {
    const root = useRootStore();
    const transport = useTargetTransport();
    const { agents, status, refresh } = useAgents();
    const [saving, setSaving] = useState(false);
    const [attribution, setAttribution] = useState<boolean>();
    const [attributionError, setAttributionError] = useState(false);
    const session = root.sessionForTransport(transport);
    const autoSync = gitAutoSyncOf(transport, session);
    const smartMode = gitSmartModeOf(transport, session);
    const [savingAttribution, setSavingAttribution] = useState(false);
    const attributionEpoch = useRef(0);
    const savingAttributionRef = useRef(false);
    const selected = commitMessageAgent(agents);
    const options = [
        { id: '$off', label: 'Off', provider: null, isDisabled: false },
        ...agents
            .filter(agent => agent.gitTextPriority !== undefined && isUsableProvider(agent))
            .slice()
            .sort((a, b) => a.gitTextPriority! - b.gitTextPriority! || a.name.localeCompare(b.name))
            .map(agent => ({
                id: agent.id,
                label: agent.name,
                provider: agent.id,
                isDisabled: !writesCommitMessages(agent),
            })),
    ];

    useEffect(() => {
        let active = true;
        setAttribution(undefined);
        setAttributionError(false);
        const load = () => {
            if (savingAttributionRef.current) return;
            const epoch = attributionEpoch.current;
            void currentPullRequestAttribution(transport).then(
                enabled => {
                    if (active && !savingAttributionRef.current && epoch === attributionEpoch.current) {
                        setAttribution(enabled);
                        setAttributionError(false);
                    }
                },
                () => {
                    if (active && !savingAttributionRef.current && epoch === attributionEpoch.current)
                        setAttributionError(true);
                }
            );
            void autoSync.read();
            void smartMode.read();
        };
        load();
        window.addEventListener('focus', load);
        // The account's choice can reach the device while the page is open.
        const stopFollowing = reaction(() => devicePreferences.delivered, load);
        return () => {
            active = false;
            stopFollowing();
            window.removeEventListener('focus', load);
        };
    }, [autoSync, smartMode, transport]);

    async function selectAttribution(enabled: boolean) {
        const epoch = ++attributionEpoch.current;
        savingAttributionRef.current = true;
        setSavingAttribution(true);
        try {
            const saved = await savePullRequestAttribution(transport, enabled);
            devicePreferences.choose('pullRequestAttribution', saved, root.sessionForTransport(transport));
            if (epoch === attributionEpoch.current) {
                setAttribution(saved);
                setAttributionError(false);
            }
        } catch {
            if (epoch === attributionEpoch.current)
                toast.error({ message: m.desktop_settings_attribution_save_failed() });
        } finally {
            if (epoch === attributionEpoch.current) {
                savingAttributionRef.current = false;
                setSavingAttribution(false);
            }
        }
    }

    async function toggleAutoSync(enabled: boolean) {
        try {
            await autoSync.save(enabled);
            devicePreferences.choose('gitAutoSync', enabled, root.sessionForTransport(transport));
        } catch (error) {
            toast.error({ title: m.desktop_settings_auto_sync_save_failed(), message: displayError(error) });
        }
    }

    async function toggleSmartMode(enabled: boolean) {
        try {
            await smartMode.saveEnabled(enabled);
            if (!smartMode.unsupported) {
                devicePreferences.choose('gitSmartMode', enabled, root.sessionForTransport(transport));
            }
        } catch (error) {
            toast.error({ title: m.desktop_settings_smart_mode_save_failed(), message: displayError(error) });
        }
    }

    async function selectAutoUpdateInterval(interval: GitAutoUpdateInterval) {
        if (interval === smartMode.autoUpdateInterval || smartMode.saving) return;
        try {
            await smartMode.saveAutoUpdateInterval(interval);
            if (!smartMode.unsupported) {
                devicePreferences.choose('gitAutoUpdateInterval', interval, root.sessionForTransport(transport));
            }
        } catch (error) {
            toast.error({ title: m.desktop_settings_auto_update_save_failed(), message: displayError(error) });
        }
    }

    async function selectProvider(provider: CommitMessageProvider | null) {
        setSaving(true);
        const result = await daemonCommand(root, transport, { type: 'agents.setCommitMessageProvider', provider });

        if (result.ok) await refresh();
        else toast.error({ message: displayError(result.error) });

        setSaving(false);
    }

    const settingsDevice = selectedSettingsDevice(root);
    const sshKeyTitle = settingsDevice?.isRemote
        ? m.desktop_ssh_key_named_device_section({ device: settingsDevice.name })
        : m.desktop_ssh_key_device_section();

    return (
        <>
            <GitHubSection />
            <GitLabSection />
            <SettingsLayout.Section title={m.desktop_ssh_key()} searchId="source-control.ssh-key">
                <SettingsLayout.Card>
                    <SettingsLayout.Row
                        icon={<Lock size={16} />}
                        title={sshKeyTitle}
                        description={m.desktop_ssh_key_section_description()}
                    >
                        <Button size="sm" variant="bordered" onPress={() => root.ui.showSettingsPage('security')}>
                            {m.desktop_ssh_key_manage_in_security()}
                        </Button>
                    </SettingsLayout.Row>
                </SettingsLayout.Card>
            </SettingsLayout.Section>
            <SettingsLayout.Section
                searchId="source-control.commit-messages"
                title={m.desktop_settings_extra_commit_messages_and_pull_requests()}
            >
                <SettingsLayout.Card>
                    <CommitAuthorRow />
                    <SettingsLayout.Row
                        searchId="source-control.git-text-provider"
                        icon={<AiStar size={16} />}
                        title={m.desktop_settings_extra_git_text_provider()}
                        description={m.desktop_settings_extra_generate_sends_changes_to_this_provider_for_commit_messages_and_pull_request_descriptions()}
                        footer={
                            selected?.textNote && (
                                <Text variant="sm" color="secondary">
                                    {i18nDaemon(selected.textNote, selected.textNoteMessage)}
                                </Text>
                            )
                        }
                    >
                        <Select
                            aria-busy={saving || undefined}
                            size="sm"
                            isDisabled={saving || status !== 'ready'}
                            items={options}
                            selectedKey={selected ? (writesCommitMessages(selected) ? selected.id : null) : '$off'}
                            placeholder={
                                selected
                                    ? m.desktop_settings_provider_selected_unavailable({ provider: selected.name })
                                    : undefined
                            }
                            onSelectionChange={(key: unknown) => {
                                const choice = options.find(option => option.id === key);

                                if (choice) void selectProvider(choice.provider);
                            }}
                        >
                            {option => (
                                <ListBoxItem id={option.id} text={option.label} isDisabled={option.isDisabled} />
                            )}
                        </Select>
                    </SettingsLayout.Row>
                    <SettingsLayout.Row
                        searchId="source-control.pr-attribution"
                        icon={<Tag size={16} />}
                        title={m.desktop_settings_extra_clowdy_attribution()}
                        description={
                            attributionError
                                ? m.desktop_settings_attribution_load_failed()
                                : m.desktop_settings_attribution_desc()
                        }
                    >
                        {attributionError ? (
                            <>
                                <Button
                                    size="sm"
                                    isDisabled={savingAttribution}
                                    onPress={() => void selectAttribution(false)}
                                >
                                    {m.desktop_settings_copy_disable()}
                                </Button>
                                <Button
                                    size="sm"
                                    isDisabled={savingAttribution}
                                    onPress={() => void selectAttribution(true)}
                                >
                                    {m.desktop_settings_copy_enable()}
                                </Button>
                            </>
                        ) : (
                            <Switch
                                size="sm"
                                isDisabled={attribution === undefined || savingAttribution}
                                isSelected={attribution ?? false}
                                onChange={enabled => void selectAttribution(enabled)}
                            />
                        )}
                    </SettingsLayout.Row>
                </SettingsLayout.Card>
            </SettingsLayout.Section>
            <SettingsLayout.Section
                title={m.desktop_settings_extra_sync()}
                description={devicePreferences.isShared ? m.desktop_settings_window_section_description() : undefined}
                searchId="source-control.sync"
            >
                <SettingsLayout.Card>
                    <SettingsLayout.Row
                        searchId="source-control.auto-sync"
                        icon={<CommitPush size={16} />}
                        title={m.desktop_settings_extra_sync_after_commit_and_merge()}
                        description={
                            autoSync.enabled === undefined && autoSync.error
                                ? settingReadError(autoSync.error, m.desktop_settings_auto_sync_read_failed())
                                : m.desktop_git_sync_after_branch_actions()
                        }
                    >
                        <Switch
                            size="sm"
                            isDisabled={autoSync.saving || autoSync.enabled === undefined}
                            isSelected={autoSync.enabled ?? false}
                            onChange={enabled => void toggleAutoSync(enabled)}
                        />
                    </SettingsLayout.Row>
                    <SettingsLayout.Row
                        searchId="source-control.smart-mode"
                        icon={<BoltBordered size={16} />}
                        title={m.desktop_git_smart_mode()}
                        description={
                            smartMode.enabled === undefined && smartMode.error
                                ? settingReadError(smartMode.error, m.desktop_settings_auto_sync_read_failed())
                                : m.desktop_git_smart_mode_description()
                        }
                    >
                        <Switch
                            size="sm"
                            isDisabled={smartMode.saving || smartMode.enabled === undefined}
                            isSelected={smartMode.enabled ?? false}
                            onChange={enabled => void toggleSmartMode(enabled)}
                        />
                    </SettingsLayout.Row>
                    <SettingsLayout.Row
                        searchId="source-control.auto-update"
                        icon={<Oclock size={16} />}
                        title={m.desktop_git_auto_update()}
                        description={
                            smartMode.unsupported
                                ? m.desktop_daemon_update_device_required()
                                : smartMode.autoUpdateInterval === undefined && smartMode.error
                                  ? settingReadError(smartMode.error, m.desktop_settings_auto_sync_read_failed())
                                  : m.desktop_git_auto_update_description()
                        }
                    >
                        <Select
                            size="sm"
                            isDisabled={
                                smartMode.saving ||
                                smartMode.unsupported ||
                                smartMode.enabled !== true ||
                                smartMode.autoUpdateInterval === undefined
                            }
                            items={AUTO_UPDATE_INTERVAL_OPTIONS}
                            selectedKey={smartMode.autoUpdateInterval ?? null}
                            placeholder=""
                            onSelectionChange={(key: unknown) => {
                                const choice = AUTO_UPDATE_INTERVAL_OPTIONS.find(option => option.id === key);
                                if (choice) void selectAutoUpdateInterval(choice.id);
                            }}
                        >
                            {option => <ListBoxItem id={option.id} text={option.label} />}
                        </Select>
                    </SettingsLayout.Row>
                </SettingsLayout.Card>
            </SettingsLayout.Section>
            {!devicePreferences.isShared && (
                <SettingsLayout.Section title={m.desktop_settings_worktrees()}>
                    <SettingsLayout.Card>
                        <WorktreeStartRow />
                        <WorktreeCleanupRow />
                    </SettingsLayout.Card>
                </SettingsLayout.Section>
            )}
        </>
    );
});

/** Settings > Source control: what the chosen device acts on, and below it the preferences of the person. */
export const SourceControlPage = observer(function SourceControlPage() {
    const root = useRootStore();
    // The part of the device above says when it cannot be reached.
    const isDeviceReady = selectedSettingsTransport(root) !== undefined;

    return (
        <SettingsLayout.Page>
            <SettingsDaemonScope isPart>
                <DeviceSourceControl />
            </SettingsDaemonScope>
            <Separator spacing={0} />
            <SettingsLayout.Section
                title={m.desktop_settings_window_section()}
                description={m.desktop_settings_window_section_description()}
            >
                <WorktreeDefaultsCard
                    beforePrefix={
                        devicePreferences.isShared &&
                        isDeviceReady && (
                            <SettingsDaemonScope isPart>
                                <WorktreeStartRow />
                            </SettingsDaemonScope>
                        )
                    }
                >
                    {devicePreferences.isShared && isDeviceReady && (
                        <SettingsDaemonScope isPart>
                            <WorktreeCleanupRow />
                        </SettingsDaemonScope>
                    )}
                </WorktreeDefaultsCard>
            </SettingsLayout.Section>
            <SettingsLayout.Section title={m.desktop_settings_extra_diffs()} searchId="source-control.diffs">
                <SettingsLayout.Card>
                    <SettingsLayout.Row
                        searchId="source-control.collapse-diffs"
                        icon={<CollapseAll size={16} />}
                        title={m.desktop_settings_extra_collapse_diffs_by_default()}
                        description={m.desktop_settings_extra_show_file_headers_when_you_open_changes()}
                    >
                        <Switch
                            size="sm"
                            isSelected={sourceControlPreferences.collapseDiffs}
                            onChange={collapse => sourceControlPreferences.setCollapseDiffs(collapse)}
                        />
                    </SettingsLayout.Row>
                    <SettingsLayout.Row
                        searchId="source-control.hide-viewed"
                        icon={<EyeOff size={16} />}
                        title={m.desktop_settings_extra_hide_viewed_files_by_default()}
                        description={m.desktop_settings_extra_leave_files_you_marked_as_viewed_out_of_the_list_when_you_open_changes()}
                    >
                        <Switch
                            size="sm"
                            isSelected={sourceControlPreferences.hideViewed}
                            onChange={hide => sourceControlPreferences.setHideViewed(hide)}
                        />
                    </SettingsLayout.Row>
                    <SettingsLayout.Row
                        searchId="source-control.wrap-lines"
                        icon={<Wrap size={16} />}
                        title={m.desktop_settings_extra_wrap_lines_by_default()}
                        description={m.desktop_settings_extra_wrap_long_lines_in_diffs_when_you_open_changes()}
                    >
                        <Switch
                            size="sm"
                            isSelected={sourceControlPreferences.wrapLines}
                            onChange={wrap => sourceControlPreferences.setWrapLines(wrap)}
                        />
                    </SettingsLayout.Row>
                </SettingsLayout.Card>
            </SettingsLayout.Section>
        </SettingsLayout.Page>
    );
});
