import { Button } from '@clowdy/components/Button';
import { Input } from '@clowdy/components/Input';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { useRef, useState } from 'react';

import { displayError } from '../../../shared/i18nDaemon';
import { useRootStore } from '../../../stores';
import {
    daemonAgentsState,
    daemonCommand,
    daemonModels,
    daemonRefreshAgents,
    useTargetTransport,
} from '../../../stores/daemonScope';
import styles from './CustomAgent.module.css';
import { formatCommandLine, parseCommandLine } from './commandLine';

import type { AgentInfo } from '@clowdy/protocol';

export function CustomAgent({ agent }: { agent?: AgentInfo }) {
    const root = useRootStore();
    const transport = useTargetTransport();
    const [draft, setDraft] = useState<string | undefined>();
    const saved = agent?.customCommand ? formatCommandLine(agent.customCommand.command, agent.customCommand.args) : '';
    const line = draft ?? saved;
    const [saving, setSaving] = useState(false);
    const savingRef = useRef(false);
    const words = parseCommandLine(line);
    const invalid = words === undefined;
    const save = async () => {
        if (!words?.[0] || savingRef.current) return;
        savingRef.current = true;
        setSaving(true);
        try {
            const input = { id: 'custom', command: words[0], args: words.slice(1) };
            const result = await daemonCommand(
                root,
                transport,
                agent ? { type: 'agent.update', ...input } : { type: 'agent.add', name: 'Custom', ...input }
            );
            if (result.ok) {
                await daemonRefreshAgents(root, transport);
                void daemonModels(root, transport).of('custom').checkCapabilities(true);
                const refreshed = daemonAgentsState(root, transport).agents.find(
                    item => item.id === 'custom'
                )?.customCommand;
                if (
                    refreshed &&
                    formatCommandLine(refreshed.command, refreshed.args) === formatCommandLine(words[0], words.slice(1))
                ) {
                    setDraft(current => (current === line ? undefined : current));
                }
                toast.success({ message: m.desktop_settings_provider_command_saved() });
            } else toast.error({ message: displayError(result.error) });
        } finally {
            savingRef.current = false;
            setSaving(false);
        }
    };

    return (
        <SettingsLayout.Block>
            <SettingsLayout.Row
                stacked
                inset={false}
                title={m.desktop_settings_copy_command()}
                description={m.desktop_settings_provider_custom_command_desc()}
            >
                <div className={styles.inputs}>
                    <Input
                        type="text"
                        size="sm"
                        value={line}
                        onChange={value => setDraft(value === saved ? undefined : value)}
                        aria-label={m.desktop_settings_copy_custom_agent_command()}
                        placeholder="hermes acp"
                        isInvalid={invalid}
                    />
                    <Button
                        variant="bordered"
                        size="sm"
                        isDisabled={!words?.[0]}
                        isPending={saving}
                        onPress={() => void save()}
                    >
                        {m.common_save()}
                    </Button>
                </div>
                {invalid && (
                    <Text variant="xs" color="danger" role="alert">
                        {m.desktop_settings_provider_close_quote()}
                    </Text>
                )}
            </SettingsLayout.Row>
        </SettingsLayout.Block>
    );
}
