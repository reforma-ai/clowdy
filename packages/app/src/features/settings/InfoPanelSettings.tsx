import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { SortableList } from '@clowdy/components/SortableList';
import { Switch } from '@clowdy/components/Switch';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { observer } from 'mobx-react-lite';

import { type InfoPanelBlock, infoPanelPreferences } from '../chats/infoPanelPreferences';
import { alwaysShowInfo } from '../sidePanel/alwaysShowInfo';

const INFO_BLOCK_META: Record<InfoPanelBlock, { title: string; description: string }> = {
    workspace: {
        get title() {
            return m.desktop_conversation_workspace();
        },
        get description() {
            return m.desktop_settings_info_panel_workspace_description();
        },
    },
    changes: {
        get title() {
            return m.desktop_workspace_source_control();
        },
        get description() {
            return m.desktop_settings_info_panel_changes_description();
        },
    },
    workProgress: {
        get title() {
            return m.desktop_conversation_work_progress();
        },
        get description() {
            return m.desktop_settings_info_panel_work_progress_description();
        },
    },
    tasks: {
        get title() {
            return m.desktop_conversation_tasks();
        },
        get description() {
            return m.desktop_settings_info_panel_tasks_description();
        },
    },
    agents: {
        get title() {
            return m.desktop_conversation_agents();
        },
        get description() {
            return m.desktop_settings_info_panel_agents_description();
        },
    },
    lastRun: {
        get title() {
            return m.desktop_run_last();
        },
        get description() {
            return m.desktop_settings_info_panel_last_run_description();
        },
    },
    changedFiles: {
        get title() {
            return m.desktop_conversation_changed_files();
        },
        get description() {
            return m.desktop_settings_info_panel_changed_files_description();
        },
    },
    commands: {
        get title() {
            return m.desktop_conversation_commands_and_links();
        },
        get description() {
            return m.desktop_settings_info_panel_commands_description();
        },
    },
};

const InfoPanelBlockRow = observer(function InfoPanelBlockRow({ block }: { block: InfoPanelBlock }) {
    const meta = INFO_BLOCK_META[block];
    return (
        <SettingsLayout.Card>
            <SettingsLayout.Row title={meta.title} description={meta.description}>
                <Switch
                    aria-label={meta.title}
                    size="sm"
                    isSelected={infoPanelPreferences.isShown(block)}
                    onChange={shown => infoPanelPreferences.setShown(block, shown)}
                />
            </SettingsLayout.Row>
        </SettingsLayout.Card>
    );
});

/** Settings > Chat > Info panel: default display toggle plus per-section visibility and order. */
export const InfoPanelSettings = observer(function InfoPanelSettings() {
    const alwaysShow = alwaysShowInfo.enabled;

    return (
        <SettingsLayout.Section title={m.desktop_settings_info_panel()} searchId="chat.info-panel">
            <SettingsLayout.Card divided>
                <SettingsLayout.Row
                    title={m.desktop_settings_copy_always_show_chat_info()}
                    description={m.desktop_settings_copy_show_chat_info_when_no_other_side_panel_is_open()}
                >
                    <Switch
                        aria-label={m.desktop_settings_copy_always_show_chat_info()}
                        size="sm"
                        isSelected={alwaysShow}
                        onChange={enabled => alwaysShowInfo.setEnabled(enabled)}
                    />
                </SettingsLayout.Row>
                <SettingsLayout.Row
                    title={m.desktop_conversation_context_usage()}
                    description={m.desktop_settings_info_panel_context_description()}
                >
                    <Switch
                        aria-label={m.desktop_conversation_context_usage()}
                        size="sm"
                        isSelected={infoPanelPreferences.isShown('context')}
                        onChange={shown => infoPanelPreferences.setShown('context', shown)}
                    />
                </SettingsLayout.Row>
            </SettingsLayout.Card>
            <Text variant="sm" color="secondary">
                {m.desktop_settings_info_panel_hint()}
            </Text>
            <SortableList
                aria-label={m.desktop_settings_info_panel_order()}
                items={infoPanelPreferences.order}
                getKey={block => block}
                getTextValue={block => INFO_BLOCK_META[block].title}
                getDragHandleOptions={() => ({ variant: 'surface', edgeOffset: '10' })}
                onChange={order => infoPanelPreferences.setOrder(order)}
            >
                {block => <InfoPanelBlockRow block={block} />}
            </SortableList>
        </SettingsLayout.Section>
    );
});
