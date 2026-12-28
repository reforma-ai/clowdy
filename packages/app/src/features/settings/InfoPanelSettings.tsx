import { Box } from '@clowdy/components/Box';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { SortableList } from '@clowdy/components/SortableList';
import { Switch } from '@clowdy/components/Switch';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { Box as BoxIcon, Checkbox, Commit, Plan, Robot2, Server, Version } from '@clowdy/icons/14';
import { History } from '@clowdy/icons/16';
import { observer } from 'mobx-react-lite';

import { type InfoPanelBlock, infoPanelPreferences } from '../chats/infoPanelPreferences';
import { alwaysShowInfo } from '../sidePanel/alwaysShowInfo';

const INFO_BLOCK_META: Record<
    InfoPanelBlock,
    { title: string; description: string; icon: typeof Version; size: number }
> = {
    changes: {
        get title() {
            return m.desktop_workspace_source_control();
        },
        get description() {
            return m.desktop_settings_info_panel_changes_description();
        },
        icon: Version,
        size: 14,
    },
    workProgress: {
        get title() {
            return m.desktop_conversation_work_progress();
        },
        get description() {
            return m.desktop_settings_info_panel_work_progress_description();
        },
        icon: Plan,
        size: 14,
    },
    tasks: {
        get title() {
            return m.desktop_conversation_tasks();
        },
        get description() {
            return m.desktop_settings_info_panel_tasks_description();
        },
        icon: Checkbox,
        size: 14,
    },
    outputs: {
        get title() {
            return m.desktop_workspace_outputs();
        },
        get description() {
            return m.desktop_settings_info_panel_outputs_description();
        },
        icon: BoxIcon,
        size: 14,
    },
    agents: {
        get title() {
            return m.desktop_conversation_agents();
        },
        get description() {
            return m.desktop_settings_info_panel_agents_description();
        },
        icon: Robot2,
        size: 14,
    },
    lastRun: {
        get title() {
            return m.desktop_run_last();
        },
        get description() {
            return m.desktop_settings_info_panel_last_run_description();
        },
        icon: History,
        size: 16,
    },
    changedFiles: {
        get title() {
            return m.desktop_conversation_changed_files();
        },
        get description() {
            return m.desktop_settings_info_panel_changed_files_description();
        },
        icon: Commit,
        size: 14,
    },
    commands: {
        get title() {
            return m.desktop_conversation_commands_and_links();
        },
        get description() {
            return m.desktop_settings_info_panel_commands_description();
        },
        icon: Server,
        size: 14,
    },
};

const InfoPanelBlockRow = observer(function InfoPanelBlockRow({ block }: { block: InfoPanelBlock }) {
    const meta = INFO_BLOCK_META[block];
    const Icon = meta.icon;
    return (
        <SettingsLayout.Row
            icon={
                <Box as="span" align="center" justify="center" style={{ width: 16 }}>
                    <Icon width={meta.size} height={meta.size} aria-hidden />
                </Box>
            }
            title={meta.title}
            description={meta.description}
        >
            <Switch
                aria-label={meta.title}
                size="sm"
                isSelected={infoPanelPreferences.isShown(block)}
                onChange={shown => infoPanelPreferences.setShown(block, shown)}
            />
        </SettingsLayout.Row>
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
                    searchId="chat.context-usage"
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
            <SettingsLayout.Card divided={false}>
                <SortableList
                    aria-label={m.desktop_settings_info_panel_order()}
                    gap="none"
                    divided
                    items={infoPanelPreferences.order}
                    getKey={block => block}
                    getTextValue={block => INFO_BLOCK_META[block].title}
                    getDragHandleOptions={() => ({ variant: 'surface', edgeOffset: '10' })}
                    onChange={order => infoPanelPreferences.setOrder(order)}
                >
                    {block => <InfoPanelBlockRow block={block} />}
                </SortableList>
            </SettingsLayout.Card>
        </SettingsLayout.Section>
    );
});
