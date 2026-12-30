import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Switch } from '@clowdy/components/Switch';
import * as m from '@clowdy/i18n/messages';

import { ReadFailed } from './ReadFailed';
import { useSkills } from './skills/useSkills';

import type { Project } from '@clowdy/protocol';

/** The system skill that teaches agents to draw widgets. While it is off, nothing about widgets is in their instructions. */
const WIDGETS_SKILL = 'clowdy:chat-widgets';
const NO_PROJECTS: readonly Project[] = [];

/** The same switch as the skill's own in Settings > Skills, where a person who thinks of the chat looks for it. Widgets already in a chat stay as they are. */
export function ChatWidgetsRow() {
    const { scope, pending, reload, toggle } = useSkills(NO_PROJECTS);
    const skills = scope('');
    const catalog = skills.status === 'ready' ? skills.catalog : undefined;
    const skill = catalog?.entries.find(entry => entry.name === WIDGETS_SKILL);

    // A device with an older Clowdy has no such skill.
    if (catalog && !skill) return null;

    return (
        <SettingsLayout.Row
            searchId="chat.widgets"
            title={m.desktop_settings_chat_widgets()}
            description={
                catalog?.systemEnabled === false
                    ? m.desktop_settings_chat_widgets_skills_off()
                    : m.desktop_settings_chat_widgets_desc()
            }
            footer={
                skills.status === 'failed' && (
                    <ReadFailed
                        message={m.desktop_skills_could_not_be_loaded_error({ error: skills.message })}
                        onRetry={reload}
                    />
                )
            }
        >
            <Switch
                size="sm"
                aria-label={m.desktop_settings_chat_widgets()}
                isSelected={Boolean(skill?.enabled && catalog?.systemEnabled)}
                isDisabled={!catalog?.systemEnabled}
                isPending={pending.has(WIDGETS_SKILL)}
                onChange={enabled => void toggle(WIDGETS_SKILL, enabled)}
            />
        </SettingsLayout.Row>
    );
}
