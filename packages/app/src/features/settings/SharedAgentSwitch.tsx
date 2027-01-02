import { Button } from '@clowdy/components/Button';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Switch } from '@clowdy/components/Switch';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import * as localizedMessages from '@clowdy/i18n/messages';
import { observer } from 'mobx-react-lite';
import { useState } from 'react';

import { displayError } from '../../shared/i18nDaemon';
import { useAgents, useRootStore } from '../../stores';
import { daemonCommand, useTargetTransport } from '../../stores/daemonScope';

import type { ReactNode } from 'react';

export const SharedAgentSwitch = observer(function SharedAgentSwitch({
    id,
    searchId,
    icon,
    title,
    description,
}: {
    id: 'subagents' | 'nativeWorkflows' | 'promptSuggestions';
    searchId?: string;
    icon?: ReactNode;
    title: string;
    description: string;
}) {
    const root = useRootStore();
    const transport = useTargetTransport();
    const { agents, status, refresh } = useAgents();
    const [saving, setSaving] = useState(false);
    const values = agents.flatMap(
        agent => agent.settings?.filter(setting => setting.id === id).map(setting => setting.value) ?? []
    );
    const mixed = values.some(Boolean) && values.some(value => !value);
    async function setEnabled(enabled: boolean) {
        setSaving(true);
        const result = await daemonCommand(root, transport, { type: 'agents.setSharedSetting', id, enabled });
        if (result.ok) await refresh();
        else toast.error({ message: displayError(result.error) });
        setSaving(false);
    }
    return (
        <SettingsLayout.Row
            searchId={searchId}
            icon={icon}
            title={title}
            description={
                mixed
                    ? m.desktop_description_providers_have_different_saved_choices_until_you_change_this_switch({
                          description,
                      })
                    : description
            }
        >
            <Switch
                size="sm"
                aria-label={title}
                isSelected={values.length > 0 && values.every(Boolean)}
                isDisabled={saving || status !== 'ready'}
                onChange={enabled => void setEnabled(enabled)}
            />
            {mixed && (
                <Button size="sm" isDisabled={saving} onPress={() => void setEnabled(false)}>
                    {localizedMessages.desktop_agents_turn_off_all()}
                </Button>
            )}
        </SettingsLayout.Row>
    );
});
