import * as m from '@clowdy/i18n/messages';
import {
    Box as BoxIcon,
    Checkbox,
    Commit,
    СontextUsage as ContextUsage,
    Diff,
    Plan,
    Robot2,
    Server,
    Version,
} from '@clowdy/icons/14';
import { History } from '@clowdy/icons/16';

import type { InfoPanelSection } from './infoPanelPreferences';

export const INFO_PANEL_SECTION_META: Record<
    InfoPanelSection,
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
    commits: {
        get title() {
            return m.desktop_conversation_commits();
        },
        get description() {
            return m.desktop_settings_info_panel_commits_description();
        },
        icon: Commit,
        size: 14,
    },
    changedFiles: {
        get title() {
            return m.desktop_conversation_changed_files();
        },
        get description() {
            return m.desktop_settings_info_panel_changed_files_description();
        },
        icon: Diff,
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
    context: {
        get title() {
            return m.desktop_conversation_context_usage();
        },
        get description() {
            return m.desktop_settings_info_panel_context_description();
        },
        icon: ContextUsage,
        size: 14,
    },
};
