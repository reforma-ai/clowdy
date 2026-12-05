import { Button } from '@clowdy/components/Button';
import { Input } from '@clowdy/components/Input';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Textarea } from '@clowdy/components/Textarea';
import { toast } from '@clowdy/components/Toast';
import { useState } from 'react';

import { useRootStore } from '../../../stores';
import styles from './CustomAgent.module.css';

import type { AgentInfo } from '@clowdy/protocol';

export function CustomAgent({ agent }: { agent?: AgentInfo }) {
    const root = useRootStore();
    const [command, setCommand] = useState(agent?.customCommand?.command ?? '');
    const [args, setArgs] = useState(agent?.customCommand?.args.join('\n') ?? '');
    const [saving, setSaving] = useState(false);
    const save = async () => {
        setSaving(true);
        const input = {
            id: 'custom',
            command: command.trim(),
            args: args
                .split('\n')
                .map(arg => arg.trim())
                .filter(Boolean),
        };
        const result = await root.command(
            agent ? { type: 'agent.update', ...input } : { type: 'agent.add', name: 'Custom', ...input }
        );
        if (result.ok) {
            await root.refreshAgents();
            await root.models.of('custom').reload(true);
        } else toast.error({ message: result.error.message });
        setSaving(false);
    };

    return (
        <SettingsLayout.Block className={styles.fields}>
            <SettingsLayout.Row
                stacked
                inset={false}
                title="Command"
                description={
                    agent
                        ? `Current: ${agent.launch}. Saving starts the agent to check its capabilities.`
                        : 'Enter an ACP program. Saving starts it to check its capabilities. Clowdy allows its permission requests by default; change this after adding it.'
                }
            >
                <Input
                    type="text"
                    size="sm"
                    value={command}
                    onChange={setCommand}
                    aria-label="Custom agent command"
                    placeholder="agent"
                />
            </SettingsLayout.Row>
            <SettingsLayout.Row stacked inset={false} title="Arguments" description="One argument per line">
                <Textarea
                    size="sm"
                    variant="bordered"
                    value={args}
                    onChange={setArgs}
                    aria-label="Custom agent arguments"
                    placeholder="acp"
                    rows={2}
                />
            </SettingsLayout.Row>
            <Button
                className={styles.save}
                variant="bordered"
                size="sm"
                isDisabled={!command.trim()}
                isPending={saving}
                onPress={() => void save()}
            >
                {agent ? 'Update command' : 'Add agent'}
            </Button>
        </SettingsLayout.Block>
    );
}
