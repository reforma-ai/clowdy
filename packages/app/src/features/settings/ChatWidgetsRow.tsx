import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Switch } from '@clowdy/components/Switch';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { Grid } from '@clowdy/icons/14';
import { observer } from 'mobx-react-lite';
import { useState } from 'react';

import { displayError } from '../../shared/i18nDaemon';
import { useRootStore } from '../../stores';
import { devicePreferences } from '../../stores/devicePreferences';

/**
 * Whether agents draw widgets, for the whole account. Each device follows it with the switch of the skill that teaches them (`WIDGETS_SKILL`): while that is off,
 * nothing about widgets is in the agents' instructions. Widgets already in a chat stay as they are.
 */
export const ChatWidgetsRow = observer(function ChatWidgetsRow() {
    const root = useRootStore();
    const [saving, setSaving] = useState(false);

    async function setEnabled(enabled: boolean) {
        setSaving(true);
        try {
            await devicePreferences.chooseForAll(root, 'chatWidgets', enabled);
        } catch (error) {
            toast.error({ message: displayError(error) });
        } finally {
            setSaving(false);
        }
    }

    return (
        <SettingsLayout.Row
            searchId="chat.widgets"
            icon={<Grid size={16} />}
            title={m.desktop_settings_chat_widgets()}
            description={m.desktop_settings_chat_widgets_desc()}
        >
            <Switch
                size="sm"
                aria-label={m.desktop_settings_chat_widgets()}
                isSelected={devicePreferences.values.chatWidgets ?? true}
                isPending={saving}
                onChange={enabled => void setEnabled(enabled)}
            />
        </SettingsLayout.Row>
    );
});
