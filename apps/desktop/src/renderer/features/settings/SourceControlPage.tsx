import { Button } from '@clowdy/components/Button';
import { ListBoxItem } from '@clowdy/components/List';
import { Select } from '@clowdy/components/Select';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Switch } from '@clowdy/components/Switch';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import { commitMessageAgent, writesCommitMessages } from '@clowdy/protocol';
import { observer } from 'mobx-react-lite';
import { useEffect, useRef, useState } from 'react';

import { useAgents, useRootStore } from '../../stores';
import {
    currentPullRequestAttribution,
    savePullRequestAttribution,
    sourceControlPreferences,
} from '../changes/sourceControlPreferences';
import { GitHubSection } from './github/GitHubSection';
import { GitLabSection } from './gitlab/GitLabSection';
import { isUsableProvider } from './providers/providerView';

import type { CommitMessageProvider } from '@clowdy/protocol';

export const SourceControlPage = observer(function SourceControlPage() {
    const root = useRootStore();
    const { agents, status, refresh } = useAgents();
    const [saving, setSaving] = useState(false);
    const [attribution, setAttribution] = useState<boolean>();
    const [attributionError, setAttributionError] = useState(false);
    const [savingAttribution, setSavingAttribution] = useState(false);
    const attributionEpoch = useRef(0);
    const savingAttributionRef = useRef(false);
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
        const load = () => {
            if (savingAttributionRef.current) return;
            const epoch = attributionEpoch.current;
            void currentPullRequestAttribution(root.transport).then(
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
        };
        load();
        window.addEventListener('focus', load);
        return () => {
            active = false;
            window.removeEventListener('focus', load);
        };
    }, [root.transport]);

    async function selectAttribution(enabled: boolean) {
        const epoch = ++attributionEpoch.current;
        savingAttributionRef.current = true;
        setSavingAttribution(true);
        try {
            const saved = await savePullRequestAttribution(root.transport, enabled);
            if (epoch === attributionEpoch.current) {
                setAttribution(saved);
                setAttributionError(false);
            }
        } catch {
            if (epoch === attributionEpoch.current) toast.error({ message: 'Could not save attribution setting' });
        } finally {
            if (epoch === attributionEpoch.current) {
                savingAttributionRef.current = false;
                setSavingAttribution(false);
            }
        }
    }

    async function selectProvider(provider: CommitMessageProvider | null) {
        setSaving(true);
        const result = await root.command({ type: 'agents.setCommitMessageProvider', provider });

        if (result.ok) await refresh();
        else toast.error({ message: result.error.message });

        setSaving(false);
    }

    return (
        <SettingsLayout.Page>
            <GitHubSection />
            <GitLabSection />
            <SettingsLayout.Section title="Commit messages and pull requests">
                <SettingsLayout.Card>
                    <SettingsLayout.Row
                        title="Git text provider"
                        description="Generate sends changes to this provider for commit messages and pull request descriptions"
                        footer={
                            selected &&
                            (selected.textNote || !writesCommitMessages(selected)) && (
                                <>
                                    {selected.textNote && (
                                        <Text variant="sm" color="secondary">
                                            {selected.textNote}
                                        </Text>
                                    )}
                                    {!writesCommitMessages(selected) && (
                                        <Button
                                            variant="inline"
                                            color="secondary"
                                            size="sm"
                                            onPress={() => root.ui.openSettings('providers')}
                                        >
                                            Set up {selected.name} in Providers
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
                            placeholder={selected ? `${selected.name} (unavailable)` : undefined}
                            onSelectionChange={(key: unknown) => {
                                const choice = options.find(option => option.id === key);

                                if (choice) void selectProvider(choice.provider);
                            }}
                        >
                            {option => <ListBoxItem id={option.id} text={option.label} />}
                        </Select>
                    </SettingsLayout.Row>
                    <SettingsLayout.Row
                        title="Clowdy attribution"
                        description={
                            attributionError
                                ? 'Could not load the attribution setting; try choosing a preference again'
                                : 'Credit Clowdy on commits and pull requests'
                        }
                    >
                        {attributionError ? (
                            <>
                                <Button
                                    size="sm"
                                    isDisabled={savingAttribution}
                                    onPress={() => void selectAttribution(false)}
                                >
                                    Disable
                                </Button>
                                <Button
                                    size="sm"
                                    isDisabled={savingAttribution}
                                    onPress={() => void selectAttribution(true)}
                                >
                                    Enable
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
            <SettingsLayout.Section title="Sync">
                <SettingsLayout.Card>
                    <SettingsLayout.Row
                        title="Sync after commit and merge"
                        description="Bring in new commits from origin and push yours when committing, updating, or merging branches"
                    >
                        <Switch
                            size="sm"
                            isSelected={sourceControlPreferences.autoSync}
                            onChange={enabled => sourceControlPreferences.setAutoSync(enabled)}
                        />
                    </SettingsLayout.Row>
                </SettingsLayout.Card>
            </SettingsLayout.Section>
            <SettingsLayout.Section title="Smart mode">
                <SettingsLayout.Card>
                    <SettingsLayout.Row
                        title="Smart mode"
                        description="Fetch origin before branch previews and update your branch from the target before merging into it"
                    >
                        <Switch
                            size="sm"
                            isSelected={sourceControlPreferences.smartMode}
                            onChange={enabled => sourceControlPreferences.setSmartMode(enabled)}
                        />
                    </SettingsLayout.Row>
                </SettingsLayout.Card>
            </SettingsLayout.Section>
            <SettingsLayout.Section title="Diffs">
                <SettingsLayout.Card>
                    <SettingsLayout.Row
                        title="Collapse diffs by default"
                        description="Show file headers when you open Changes"
                    >
                        <Switch
                            size="sm"
                            isSelected={sourceControlPreferences.collapseDiffs}
                            onChange={collapse => sourceControlPreferences.setCollapseDiffs(collapse)}
                        />
                    </SettingsLayout.Row>
                    <SettingsLayout.Row
                        title="Hide viewed files by default"
                        description="Leave files you marked as viewed out of the list when you open Changes"
                    >
                        <Switch
                            size="sm"
                            isSelected={sourceControlPreferences.hideViewed}
                            onChange={hide => sourceControlPreferences.setHideViewed(hide)}
                        />
                    </SettingsLayout.Row>
                    <SettingsLayout.Row
                        title="Wrap lines by default"
                        description="Wrap long lines in diffs when you open Changes"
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
