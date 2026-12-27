import { Button } from '@clowdy/components/Button';
import { ListBoxItem } from '@clowdy/components/List';
import { Select } from '@clowdy/components/Select';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Switch } from '@clowdy/components/Switch';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { commitMessageAgent, writesCommitMessages } from '@clowdy/protocol';
import { observer } from 'mobx-react-lite';
import { useEffect, useRef, useState } from 'react';

import { displayError, i18nDaemon } from '../../shared/i18nDaemon';
import { useAgents, useRootStore } from '../../stores';
import { daemonCommand, useTargetTransport } from '../../stores/daemonScope';
import {
    currentPullRequestAttribution,
    saveGitAutoSync,
    savePullRequestAttribution,
    sourceControlPreferences,
    syncGitAutoSync,
} from '../changes/sourceControlPreferences';
import { GitHubSection } from './github/GitHubSection';
import { GitLabSection } from './gitlab/GitLabSection';
import { isUsableProvider } from './providers/providerView';
import { SshKeySection } from './sshKey/SshKeyCard';
import { WorktreeDefaultsCard } from './WorktreeDefaultsCard';

import type { CommitMessageProvider } from '@clowdy/protocol';

export const SourceControlPage = observer(function SourceControlPage() {
    const root = useRootStore();
    const transport = useTargetTransport();
    const { agents, status, refresh } = useAgents();
    const [saving, setSaving] = useState(false);
    const [attribution, setAttribution] = useState<boolean>();
    const [attributionError, setAttributionError] = useState(false);
    const isLocalDaemon = transport === root.transport;
    const [remoteAutoSync, setRemoteAutoSync] = useState<boolean>();
    const [savingAttribution, setSavingAttribution] = useState(false);
    const [savingAutoSync, setSavingAutoSync] = useState(false);
    const attributionEpoch = useRef(0);
    const savingAttributionRef = useRef(false);
    const autoSyncEpoch = useRef(0);
    const savingAutoSyncRef = useRef(false);
    const selected = commitMessageAgent(agents);
    const options = [
        { id: '$off', label: 'Off', provider: null },
        ...agents
            .filter(agent => agent.gitTextPriority !== undefined && isUsableProvider(agent))
            .slice()
            .sort((a, b) => a.gitTextPriority! - b.gitTextPriority! || a.name.localeCompare(b.name))
            .map(agent => ({ id: agent.id, label: agent.name, provider: agent.id })),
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
            if (!savingAutoSyncRef.current) {
                const syncEpoch = autoSyncEpoch.current;
                if (isLocalDaemon) {
                    void syncGitAutoSync(transport).catch(() => undefined);
                } else {
                    void transport.getGitAutoSync().then(
                        ({ enabled }) => {
                            if (active && !savingAutoSyncRef.current && syncEpoch === autoSyncEpoch.current) {
                                setRemoteAutoSync(enabled);
                            }
                        },
                        () => undefined
                    );
                }
            }
        };
        if (!isLocalDaemon) setRemoteAutoSync(undefined);
        load();
        window.addEventListener('focus', load);
        return () => {
            active = false;
            window.removeEventListener('focus', load);
        };
    }, [isLocalDaemon, transport]);

    async function selectAttribution(enabled: boolean) {
        const epoch = ++attributionEpoch.current;
        savingAttributionRef.current = true;
        setSavingAttribution(true);
        try {
            const saved = await savePullRequestAttribution(transport, enabled);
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
        const previous = isLocalDaemon ? sourceControlPreferences.autoSync : (remoteAutoSync ?? true);
        const epoch = ++autoSyncEpoch.current;
        savingAutoSyncRef.current = true;
        setSavingAutoSync(true);
        if (isLocalDaemon) {
            sourceControlPreferences.applyAutoSync(enabled);
        } else {
            setRemoteAutoSync(enabled);
        }
        try {
            if (isLocalDaemon) {
                await saveGitAutoSync(transport, enabled);
            } else {
                const saved = await transport.setGitAutoSync(enabled);
                if (epoch === autoSyncEpoch.current) setRemoteAutoSync(saved.enabled);
            }
        } catch {
            if (epoch === autoSyncEpoch.current) {
                if (isLocalDaemon) {
                    sourceControlPreferences.applyAutoSync(previous);
                } else {
                    setRemoteAutoSync(previous);
                }
                toast.error({ message: m.desktop_settings_auto_sync_save_failed() });
            }
        } finally {
            if (epoch === autoSyncEpoch.current) {
                savingAutoSyncRef.current = false;
                setSavingAutoSync(false);
            }
        }
    }

    async function selectProvider(provider: CommitMessageProvider | null) {
        setSaving(true);
        const result = await daemonCommand(root, transport, { type: 'agents.setCommitMessageProvider', provider });

        if (result.ok) await refresh();
        else toast.error({ message: displayError(result.error) });

        setSaving(false);
    }

    return (
        <SettingsLayout.Page>
            <GitHubSection />
            <GitLabSection />
            <SshKeySection />
            <SettingsLayout.Section
                searchId="source-control.commit-messages"
                title={m.desktop_settings_extra_commit_messages_and_pull_requests()}
            >
                <SettingsLayout.Card>
                    <SettingsLayout.Row
                        searchId="source-control.git-text-provider"
                        title={m.desktop_settings_extra_git_text_provider()}
                        description={m.desktop_settings_extra_generate_sends_changes_to_this_provider_for_commit_messages_and_pull_request_descriptions()}
                        footer={
                            selected &&
                            (selected.textNote || !writesCommitMessages(selected)) && (
                                <>
                                    {selected.textNote && (
                                        <Text variant="sm" color="secondary">
                                            {i18nDaemon(selected.textNote, selected.textNoteMessage)}
                                        </Text>
                                    )}
                                    {!writesCommitMessages(selected) && (
                                        <Button
                                            variant="inline"
                                            color="secondary"
                                            size="sm"
                                            onPress={() => root.ui.openSettings('providers')}
                                        >
                                            {m.desktop_settings_provider_setup_selected({ provider: selected.name })}
                                        </Button>
                                    )}
                                </>
                            )
                        }
                    >
                        <Select
                            aria-busy={saving || undefined}
                            size="sm"
                            isDisabled={saving || status !== 'ready'}
                            items={options}
                            selectedKey={selected ? (isUsableProvider(selected) ? selected.id : null) : '$off'}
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
                            {option => <ListBoxItem id={option.id} text={option.label} />}
                        </Select>
                    </SettingsLayout.Row>
                    <SettingsLayout.Row
                        searchId="source-control.pr-attribution"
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
            <SettingsLayout.Section title={m.desktop_settings_extra_sync()} searchId="source-control.sync">
                <SettingsLayout.Card>
                    <SettingsLayout.Row
                        searchId="source-control.auto-sync"
                        title={m.desktop_settings_extra_sync_after_commit_and_merge()}
                        description={m.desktop_git_sync_after_branch_actions()}
                    >
                        <Switch
                            size="sm"
                            isDisabled={savingAutoSync || (!isLocalDaemon && remoteAutoSync === undefined)}
                            isSelected={isLocalDaemon ? sourceControlPreferences.autoSync : (remoteAutoSync ?? false)}
                            onChange={enabled => void toggleAutoSync(enabled)}
                        />
                    </SettingsLayout.Row>
                    <SettingsLayout.Row
                        searchId="source-control.smart-mode"
                        title={m.desktop_git_smart_mode()}
                        description={m.desktop_git_smart_mode_description()}
                    >
                        <Switch
                            size="sm"
                            isSelected={sourceControlPreferences.smartMode}
                            onChange={enabled => sourceControlPreferences.setSmartMode(enabled)}
                        />
                    </SettingsLayout.Row>
                </SettingsLayout.Card>
            </SettingsLayout.Section>
            <SettingsLayout.Section title={m.desktop_settings_worktrees()}>
                <WorktreeDefaultsCard />
            </SettingsLayout.Section>
            <SettingsLayout.Section title={m.desktop_settings_extra_diffs()} searchId="source-control.diffs">
                <SettingsLayout.Card>
                    <SettingsLayout.Row
                        searchId="source-control.collapse-diffs"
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
