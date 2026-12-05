import { Button } from '@clowdy/components/Button';
import { Input } from '@clowdy/components/Input';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import { useState } from 'react';

import { useRootStore } from '../../../stores';
import styles from './CustomAgent.module.css';
import { formatCommandLine, parseCommandLine } from './commandLine';

import type { AgentInfo } from '@clowdy/protocol';

export function CustomAgent({ agent }: { agent?: AgentInfo }) {
    const root = useRootStore();
    const [draft, setDraft] = useState<string | undefined>();
    const saved = agent?.customCommand ? formatCommandLine(agent.customCommand.command, agent.customCommand.args) : '';
    const line = draft ?? saved;
    const [saving, setSaving] = useState(false);
    const words = parseCommandLine(line);
    const invalid = words === undefined;
    const save = async () => {
        if (!words?.[0]) return;
        setSaving(true);
        const input = { id: 'custom', command: words[0], args: words.slice(1) };
        const result = await root.command(
            agent ? { type: 'agent.update', ...input } : { type: 'agent.add', name: 'Custom', ...input }
        );
        if (result.ok) {
            await root.refreshAgents();
            await root.models.of('custom').checkCapabilities(true);
            const refreshed = root.agents.find(item => item.id === 'custom')?.customCommand;
            if (
                refreshed &&
                formatCommandLine(refreshed.command, refreshed.args) === formatCommandLine(words[0], words.slice(1))
            ) {
                setDraft(current => (current === line ? undefined : current));
            }
        } else toast.error({ message: result.error.message });
        setSaving(false);
    };

    return (
        <SettingsLayout.Block className={styles.fields}>
            <SettingsLayout.Row
                stacked
                inset={false}
                title="Command"
                description="Saving starts the agent to check its capabilities. The agent may run actions without asking."
            >
                <Input
                    type="text"
                    size="sm"
                    value={line}
                    onChange={value => setDraft(value === saved ? undefined : value)}
                    aria-label="Custom agent command"
                    placeholder="hermes acp"
                    isInvalid={invalid}
                />
                {invalid && (
                    <Text variant="xs" color="danger" role="alert">
                        Close the quotation mark
                    </Text>
                )}
            </SettingsLayout.Row>
            <Button
                className={styles.save}
                variant="bordered"
                size="sm"
                isDisabled={!words?.[0]}
                isPending={saving}
                onPress={() => void save()}
            >
                Save
            </Button>
        </SettingsLayout.Block>
    );
}
