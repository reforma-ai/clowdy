import * as m from '@clowdy/i18n/messages';
import { ARCHIVE_RETENTION_DAYS } from '@clowdy/protocol';

import { CLOUD_BACKEND_NAME } from '../../bridge/backends';
import { DARK_PRESETS, LIGHT_PRESETS } from '../../colorScheme';
import { groupHelpEntries } from '../../hotkeys/helpEntries';
import { shortcutEntries } from '../../shell/keymap';
import { CHAT_LIST_OPTIONS } from '../agents/chatListPreferences';
import { SOUND_OPTIONS } from '../notifications/notificationPreferences';
import { SIDE_PANEL_TAB_LABELS } from '../sidePanel/commands';
import { colors, shapes } from '../sidePanel/mascotAppearance';
import { PANEL_MEMORY_OPTIONS } from '../sidePanel/panelMemoryPreference';
import { isUsableProvider } from './providers/providerView';

import type { SettingsSearchResult, SettingsStackItem } from '@clowdy/components/SettingsLayout';
import type { AgentInfo } from '@clowdy/protocol';
import type { ReactNode } from 'react';
import type { SettingsPage } from '../../stores';

export interface SettingsSearchPageMeta {
    id: SettingsPage;
    label: string;
    group?: string;
    icon?: ReactNode;
}

export interface SettingsSearchContext {
    cloudOnly?: boolean;
    compact?: boolean;
    hasWebAuth?: boolean;
    hasCloud?: boolean;
    hasRemoteAccess?: boolean;
    hasWorkPlace?: boolean;
    hasSshKeys?: boolean;
    /** The SSH keys are those of a phone, which the page then says. */
    isPhoneSshKeys?: boolean;
    hasReleaseChannel?: boolean;
    canClearBrowsingData?: boolean;
    hasComputerUse?: boolean;
    showsIdleActivity?: boolean;
    isDarwin?: boolean;
}

export interface SettingsSearchEntry {
    id: string;
    pageId: SettingsPage;
    label: () => string;
    description?: () => string;
    options?: () => readonly string[];
    targetId?: string;
    stack?: () => readonly SettingsStackItem[];
    keywords?: string;
    when?: (context: SettingsSearchContext) => boolean;
}

const STATIC_ENTRIES: readonly SettingsSearchEntry[] = [
    {
        id: 'developer-tools.languages',
        pageId: 'developer-tools',
        targetId: 'developer-tools.languages',
        label: m.desktop_tools_languages,
        description: m.desktop_tools_description,
        keywords:
            'node npm npx python java go rust cargo rustup dotnet .net csharp php ruby gem bundle runtime install ignore version',
    },
    {
        id: 'developer-tools.mobile',
        pageId: 'developer-tools',
        targetId: 'developer-tools.mobile',
        label: m.desktop_tools_mobile,
        description: m.desktop_tools_description,
        keywords: 'xcode ios iphone ipad cocoapods pod android sdk adb sdkmanager flutter dart install ignore version',
    },
    {
        id: 'developer-tools.package-managers',
        pageId: 'developer-tools',
        targetId: 'developer-tools.package-managers',
        label: m.desktop_tools_package_managers,
        description: m.desktop_tools_description,
        keywords: 'bun pnpm uv install ignore version',
    },
    {
        id: 'developer-tools.source-control',
        pageId: 'developer-tools',
        targetId: 'developer-tools.source-control',
        label: m.desktop_workspace_source_control,
        description: m.desktop_tools_description,
        keywords: 'git github gh gitlab glab cli install ignore version',
    },
    {
        id: 'developer-tools.utilities',
        pageId: 'developer-tools',
        targetId: 'developer-tools.utilities',
        label: m.desktop_tools_utilities,
        description: m.desktop_tools_description,
        keywords: 'docker ripgrep rg jq install ignore version',
    },
    // Appearance
    {
        id: 'appearance.language',
        pageId: 'appearance',
        targetId: 'appearance.language',
        label: m.desktop_language,
        description: m.desktop_language_description,
        options: () => [m.desktop_language_system(), 'English', 'Español', 'Русский'],
        keywords: 'locale english spanish russian',
    },
    {
        id: 'appearance.color-theme',
        pageId: 'appearance',
        targetId: 'appearance.color-theme',
        label: m.desktop_color_theme,
        description: m.desktop_preferred_theme,
        options: () => [m.desktop_light(), m.desktop_dark(), m.desktop_system()],
        keywords: 'dark light system mode theme',
    },
    {
        id: 'appearance.color-scheme',
        pageId: 'appearance',
        targetId: 'appearance.color-scheme',
        label: m.desktop_color_scheme,
        description: m.desktop_color_scheme_description,
        options: () => [
            ...new Set([
                m.desktop_color_scheme_preset_default(),
                ...LIGHT_PRESETS.map(preset => preset.label),
                ...DARK_PRESETS.map(preset => preset.label),
                m.desktop_color_scheme_background(),
                m.desktop_color_scheme_accent(),
                m.desktop_color_scheme_contrast(),
                m.desktop_window_translucency(),
            ]),
        ],
        keywords:
            'custom palette reforma github atom one ayu catppuccin nord cobalt2 monokai everforest dracula solarized tokyo night rose pine vitesse base background accent contrast translucency colors presets',
    },
    {
        id: 'appearance.window-translucency',
        pageId: 'appearance',
        targetId: 'appearance.color-scheme',
        label: m.desktop_window_translucency,
        description: m.desktop_window_translucency_description,
        keywords: 'blur glass transparency vibrancy mica material opacity solid frame chrome',
    },
    {
        id: 'appearance.diagram-style',
        pageId: 'appearance',
        targetId: 'appearance.diagram-style',
        label: m.desktop_diagram_style,
        description: m.desktop_diagram_style_description,
        options: () => [m.desktop_diagram_style_classic(), m.desktop_diagram_style_hand_drawn()],
        keywords: 'mermaid chart flowchart sketch',
    },
    {
        id: 'appearance.space-switcher',
        pageId: 'appearance',
        targetId: 'appearance.space-switcher',
        label: m.desktop_settings_copy_space_switcher,
        description: m.desktop_switch_spaces,
        options: () => [m.desktop_top_tabs(), m.desktop_side_rail(), m.desktop_paginator()],
        keywords: 'tabs rail paginator',
    },
    {
        id: 'appearance.side-rails',
        pageId: 'appearance',
        targetId: 'appearance.side-rails',
        label: m.desktop_side_rails,
        description: m.desktop_settings_copy_choose_how_icons_and_labels_appear_in_the_side_rails,
        options: () => [m.desktop_settings_rail_normal(), m.desktop_settings_rail_compact()],
        keywords: 'compact labels icons',
    },
    {
        id: 'appearance.mascot',
        pageId: 'appearance',
        targetId: 'appearance.mascot',
        label: m.desktop_settings_copy_mascot,
        keywords: 'shape color corner',
    },
    {
        id: 'appearance.mascot-shape',
        pageId: 'appearance',
        targetId: 'appearance.mascot-shape',
        label: m.desktop_settings_copy_shape,
        options: () => Object.keys(shapes),
        keywords: 'mascot corner',
    },
    {
        id: 'appearance.mascot-color',
        pageId: 'appearance',
        targetId: 'appearance.mascot-color',
        label: m.desktop_settings_copy_color,
        options: () => Object.keys(colors),
        keywords: 'mascot swatch corner',
    },
    {
        id: 'appearance.side-panel',
        pageId: 'appearance',
        targetId: 'appearance.side-panel',
        label: m.desktop_settings_copy_side_panel,
        options: () => Object.values(SIDE_PANEL_TAB_LABELS),
        keywords: 'right panel tab order',
    },
    {
        id: 'appearance.remember-panel-tab',
        pageId: 'appearance',
        targetId: 'appearance.remember-panel-tab',
        label: m.desktop_settings_copy_remember_right_panel_tab,
        description: m.desktop_settings_copy_choose_where_clowdy_remembers_which_right_panel_tab_is_open,
        options: () => PANEL_MEMORY_OPTIONS.map(option => option.label),
    },
    {
        id: 'appearance.always-show-chat-info',
        pageId: 'appearance',
        targetId: 'appearance.always-show-chat-info',
        label: m.desktop_settings_copy_always_show_chat_info,
        description: m.desktop_settings_copy_show_chat_info_when_no_other_side_panel_is_open,
    },
    {
        id: 'appearance.close-panel-with-last-tab',
        pageId: 'appearance',
        targetId: 'appearance.close-panel-with-last-tab',
        label: m.desktop_settings_copy_close_panel_with_last_tab,
        description:
            m.desktop_settings_copy_close_the_side_panel_when_you_close_its_last_file_terminal_browser_tab_or_ask_chat,
    },
    {
        id: 'appearance.info-panel',
        pageId: 'appearance',
        targetId: 'appearance.info-panel-sections',
        label: m.desktop_settings_info_panel,
        description: m.desktop_settings_info_panel_hint,
        options: () => [
            m.desktop_settings_info_panel_order(),
            m.desktop_conversation_context_usage(),
            m.desktop_workspace_source_control(),
            m.desktop_conversation_work_progress(),
            m.desktop_conversation_tasks(),
            m.desktop_workspace_outputs(),
            m.desktop_conversation_agents(),
            m.desktop_run_last(),
            m.desktop_conversation_changed_files(),
            m.desktop_conversation_commands_and_links(),
        ],
        keywords: 'info panel sections order visibility context always show chat info',
    },
    {
        id: 'appearance.context-usage',
        pageId: 'appearance',
        targetId: 'appearance.info-panel-sections',
        label: m.desktop_conversation_context_usage,
        description: m.desktop_settings_info_panel_context_description,
    },

    // Chat
    {
        id: 'chat.busy-enter',
        pageId: 'chat',
        targetId: 'chat.busy-enter',
        label: m.desktop_settings_copy_send_a_message_while_the_agent_is_working,
        options: () => [m.desktop_settings_copy_steer(), m.desktop_settings_copy_queue()],
        keywords: 'steer queue enter',
    },
    {
        id: 'chat.swipe-reply',
        pageId: 'chat',
        targetId: 'chat.swipe-reply',
        label: m.desktop_settings_copy_swipe_a_message_to_reply,
        description: m.desktop_settings_copy_swipe_left_over_a_message_and_let_go_to_reply_to_it,
        when: context => !context.compact,
    },
    {
        id: 'chat.prompt-suggestions',
        pageId: 'chat',
        targetId: 'chat.prompt-suggestions',
        label: m.desktop_settings_copy_suggest_next_messages,
        description: m.desktop_settings_copy_let_supported_agents_suggest_your_next_message_in_new_sessions,
    },
    {
        id: 'chat.widgets',
        pageId: 'chat',
        targetId: 'chat.widgets',
        label: m.desktop_settings_chat_widgets,
        description: m.desktop_settings_chat_widgets_desc,
    },
    {
        id: 'chat.recaps',
        pageId: 'chat',
        targetId: 'chat.recaps',
        label: m.desktop_settings_copy_show_recaps,
        description: m.desktop_settings_copy_show_short_summaries_and_progress_checklists_below_agent_messages,
    },
    {
        id: 'chat.idle-context',
        pageId: 'chat',
        targetId: 'chat.idle-context',
        label: m.desktop_settings_chat_idle_context,
        description: m.desktop_settings_chat_idle_context_description,
    },
    {
        id: 'chat.above-composer',
        pageId: 'chat',
        targetId: 'chat.above-composer',
        label: m.desktop_settings_copy_above_the_composer,
        options: () => [
            m.desktop_settings_chat_show_running(),
            m.desktop_settings_chat_show_tasks(),
            m.desktop_settings_chat_show_work_progress(),
            m.desktop_settings_chat_show_ci(),
            m.desktop_settings_chat_show_last_run(),
            m.desktop_settings_copy_when_info_is_closed(),
            m.desktop_settings_copy_always(),
            m.desktop_settings_copy_hide(),
        ],
        keywords: 'above composer running agents changes last run ci tasks banner',
    },
    {
        id: 'chat.new-chats',
        pageId: 'chat',
        targetId: 'chat.new-chats',
        label: m.desktop_settings_extra_new_chats,
        keywords: 'default agent autopilot',
    },
    {
        id: 'chat.default-agent',
        pageId: 'chat',
        targetId: 'chat.default-agent',
        label: m.desktop_settings_extra_agent,
        description:
            m.desktop_settings_extra_the_agent_a_new_chat_starts_with_last_used_keeps_the_one_you_picked_in_your_previous_chat,
        options: () => [m.desktop_last_used()],
        keywords: 'default provider model autopilot',
    },
    {
        id: 'chat.default-mode',
        pageId: 'chat',
        targetId: 'chat.default-mode',
        label: m.desktop_conversation_autopilot,
        description:
            m.desktop_settings_extra_whether_a_new_chat_decides_on_its_own_last_used_keeps_the_choice_of_your_previous_chat,
        options: () => [
            m.desktop_last_used(),
            m.desktop_autopilot_manual(),
            m.desktop_autopilot_safe(),
            m.desktop_autopilot_full(),
        ],
        keywords: 'default mode preset',
    },
    {
        id: 'chat.title-provider',
        pageId: 'chat',
        targetId: 'chat.title-provider',
        label: m.desktop_settings_copy_title_provider,
        description:
            m.desktop_settings_extra_the_first_message_of_a_chat_that_its_agent_does_not_name_itself_is_sent_to_this_provider_to_write_a_short_title,
        options: () => [m.desktop_settings_chat_first_words()],
    },
    {
        id: 'chat.image-provider',
        pageId: 'chat',
        targetId: 'chat.image-provider',
        label: m.desktop_settings_image_provider,
        description: m.desktop_settings_image_provider_description,
        options: () => [m.desktop_settings_image_automatic(), m.desktop_settings_image_off()],
        keywords: 'image generation fallback',
    },
    {
        id: 'chat.image-fallback',
        pageId: 'chat',
        targetId: 'chat.image-fallback',
        label: m.desktop_settings_image_fallback,
        description: m.desktop_settings_image_fallback_description,
        options: () => [m.desktop_settings_copy_none()],
        keywords: 'image generation provider',
    },
    {
        id: 'chat.agents-list',
        pageId: 'chat',
        targetId: 'chat.agents-list',
        label: m.desktop_settings_copy_agents_list,
        options: () => CHAT_LIST_OPTIONS.map(option => option.title),
    },
    ...CHAT_LIST_OPTIONS.map(
        (option): SettingsSearchEntry => ({
            id: `chat.agents-list.${option.id}`,
            pageId: 'chat',
            targetId: `chat.agents-list.${option.id}`,
            label: () => option.title,
            description: () => option.description,
        })
    ),
    {
        id: 'chat.archive-retention',
        pageId: 'chat',
        targetId: 'chat.archive-retention',
        label: m.desktop_settings_extra_delete_archived_chats,
        options: () => [
            m.desktop_settings_copy_never(),
            ...ARCHIVE_RETENTION_DAYS.map(days => m.desktop_settings_archive_retention_days({ days })),
        ],
        keywords: 'archive retention cleanup',
    },

    // Dictation
    {
        id: 'dictation.model',
        pageId: 'dictation',
        targetId: 'dictation.model',
        label: m.desktop_settings_extra_speech_model,
        keywords: 'voice speech whisper',
    },
    {
        id: 'dictation.input-device',
        pageId: 'dictation',
        targetId: 'dictation.input-device',
        label: m.desktop_settings_extra_input_device,
        description: m.desktop_settings_extra_choose_the_microphone_used_for_dictation,
        keywords: 'microphone audio voice',
    },

    // Notifications
    {
        id: 'notifications.show-activity',
        pageId: 'notifications',
        targetId: 'notifications.show-activity',
        label: m.desktop_settings_extra_show_activity,
        description: m.desktop_settings_extra_show_running_agents_and_unread_chats,
        options: () => [
            m.desktop_settings_activity_automatic(),
            m.desktop_settings_copy_hidden(),
            m.desktop_settings_copy_in_the_app_header(),
            m.desktop_settings_copy_in_menu_bar(),
            m.desktop_settings_copy_in_system_tray(),
            m.desktop_settings_copy_next_to_the_notch(),
            m.desktop_settings_copy_dynamic_island(),
        ],
        keywords: 'notch dynamic island indicator',
    },
    {
        id: 'notifications.hide-idle',
        pageId: 'notifications',
        targetId: 'notifications.hide-idle',
        label: m.desktop_settings_extra_hide_activity_when_idle,
        description: m.desktop_settings_extra_hide_activity_when_idle_description,
        when: context => context.showsIdleActivity !== false,
    },
    {
        id: 'notifications.notify-about',
        pageId: 'notifications',
        targetId: 'notifications.notify-about',
        label: m.desktop_settings_extra_notify_me_about,
        description: m.desktop_settings_extra_choose_which_chat_events_play_sounds_and_show_notifications,
        options: () => [
            m.desktop_settings_copy_chats(),
            m.desktop_settings_copy_chats_and_threads(),
            m.desktop_settings_copy_chats_needing_attention(),
            m.desktop_settings_copy_none(),
        ],
    },
    {
        id: 'notifications.open-chat',
        pageId: 'notifications',
        targetId: 'notifications.open-chat',
        label: m.desktop_settings_extra_in_the_open_chat,
        description: m.desktop_settings_extra_what_happens_when_the_chat_is_open_and_the_window_is_focused,
        options: () => [
            m.desktop_settings_copy_sound_and_notification(),
            m.desktop_settings_copy_sound_only(),
            m.desktop_settings_copy_notification_only(),
            m.desktop_settings_copy_disabled(),
        ],
    },
    {
        id: 'notifications.show-as',
        pageId: 'notifications',
        targetId: 'notifications.show-as',
        label: m.desktop_settings_extra_show_notifications_as,
        options: () => [
            m.desktop_settings_copy_system_notification(),
            m.desktop_settings_copy_in_app_toast(),
            m.desktop_settings_copy_island_notification(),
        ],
        keywords: 'toast banner system alert',
    },
    {
        id: 'notifications.while-working',
        pageId: 'notifications',
        targetId: 'notifications.while-working',
        label: m.desktop_settings_extra_replies_while_agents_work,
        description:
            m.desktop_settings_extra_notify_when_a_chat_replies_while_nested_agents_or_threads_are_still_working,
    },
    {
        id: 'notifications.sounds',
        pageId: 'notifications',
        targetId: 'notifications.sounds',
        label: m.desktop_settings_copy_sounds,
        description: m.desktop_settings_extra_sounds_follow_your_choices_in_notify_me_about_and_in_the_open_chat,
        options: () => SOUND_OPTIONS.map(option => option.label),
        keywords: 'audio chime alert',
    },
    {
        id: 'notifications.completion-sound',
        pageId: 'notifications',
        targetId: 'notifications.completion-sound',
        label: m.desktop_settings_extra_chat_completed,
        options: () => SOUND_OPTIONS.map(option => option.label),
        keywords: 'sound audio',
    },
    {
        id: 'notifications.attention-sound',
        pageId: 'notifications',
        targetId: 'notifications.attention-sound',
        label: m.desktop_settings_extra_attention_needed,
        options: () => SOUND_OPTIONS.map(option => option.label),
        keywords: 'sound audio',
    },

    // Files
    {
        id: 'files.show-hidden',
        pageId: 'files',
        targetId: 'files.show-hidden',
        label: m.common_show_hidden_files,
        description: m.desktop_settings_copy_files_that_start_with_a_dot_and_node_modules,
        keywords: 'dotfiles',
    },
    {
        id: 'files.default-ide',
        pageId: 'files',
        targetId: 'files.default-ide',
        label: m.desktop_settings_copy_default_ide,
        description: m.desktop_settings_copy_the_editor_that_opens_a_folder_as_a_workspace,
        keywords: 'editor vscode cursor zed',
    },
    {
        id: 'files.default-file-manager',
        pageId: 'files',
        targetId: 'files.default-file-manager',
        label: m.desktop_settings_copy_default_file_manager,
        description: m.desktop_settings_copy_the_program_that_shows_a_folder_with_the_rest_of_your_files,
        keywords: 'finder explorer',
    },
    {
        id: 'files.default-terminal',
        pageId: 'files',
        targetId: 'files.default-terminal',
        label: m.desktop_settings_copy_default_terminal,
        description: m.desktop_settings_copy_the_terminal_that_opens_a_shell_in_a_folder,
        keywords: 'iterm ghostty warp kitty',
    },

    // Browser
    {
        id: 'browser.enabled',
        pageId: 'browser',
        targetId: 'browser.enabled',
        label: m.desktop_connections_built_in_browser,
        description: m.desktop_connections_show_the_browser_tab_and_let_agents_use_it,
    },
    {
        id: 'browser.site-access',
        pageId: 'browser',
        targetId: 'browser.site-access',
        label: m.desktop_connections_site_access,
        description: m.desktop_connections_choose_when_agents_need_approval_to_use_a_site,
        options: () => [m.desktop_connections_ask_once_per_site(), m.desktop_connections_allow_all_sites()],
    },
    {
        id: 'browser.web-links',
        pageId: 'browser',
        targetId: 'browser.web-links',
        label: m.desktop_connections_web_links,
        description: m.desktop_connections_where_links_to_websites_in_chats_and_terminals_open,
        options: () => [m.desktop_connections_clowdy_browser(), m.desktop_connections_system_browser()],
    },
    {
        id: 'browser.local-links',
        pageId: 'browser',
        targetId: 'browser.local-links',
        label: m.desktop_connections_local_development_links,
        description: m.desktop_connections_where_links_to_localhost_and_other_servers_on_this_computer_open,
        options: () => [m.desktop_connections_clowdy_browser(), m.desktop_connections_system_browser()],
        keywords: 'localhost',
    },
    {
        id: 'browser.downloads-location',
        pageId: 'browser',
        targetId: 'browser.downloads-location',
        label: m.desktop_connections_downloads,
        keywords: 'folder path save',
    },
    {
        id: 'browser.ask-where-to-save',
        pageId: 'browser',
        targetId: 'browser.ask-where-to-save',
        label: m.desktop_connections_ask_where_to_save_downloads,
        description: m.desktop_connections_choose_a_place_for_each_file_instead_of_saving_it_in_the_folder_above,
    },
    {
        id: 'browser.clear-data',
        pageId: 'browser',
        targetId: 'browser.clear-data',
        label: m.desktop_connections_clear_browsing_data,
        description: m.desktop_connections_delete_the_cookies_site_data_and_cached_files_of_the_browser,
        keywords: 'cookies cache',
        when: context => context.canClearBrowsingData !== false,
    },
    {
        id: 'browser.import-data',
        pageId: 'browser',
        targetId: 'browser.import-data',
        label: m.desktop_connections_import_browser_data,
        keywords: 'chrome safari arc firefox cookies',
    },

    // Computer Use
    {
        id: 'computer-use.enable',
        pageId: 'computer-use',
        targetId: 'computer-use.enable',
        label: m.desktop_computer_use_enable,
    },
    {
        id: 'computer-use.always-allowed',
        pageId: 'computer-use',
        targetId: 'computer-use.always-allowed',
        label: m.desktop_computer_use_always_allowed,
        when: context => context.hasComputerUse !== false,
    },
    {
        id: 'computer-use.protected',
        pageId: 'computer-use',
        targetId: 'computer-use.protected',
        label: m.desktop_computer_use_protected,
        keywords: 'terminal password authenticator',
        when: context => context.hasComputerUse !== false,
    },

    // Source Control
    {
        id: 'source-control.github',
        pageId: 'source-control',
        targetId: 'source-control.github',
        label: () => 'GitHub',
        keywords: 'gh cli app pull request repository',
    },
    {
        id: 'source-control.gitlab',
        pageId: 'source-control',
        targetId: 'source-control.gitlab',
        label: () => 'GitLab',
        keywords: 'glab cli merge request',
    },
    {
        id: 'security.device-ssh-key',
        pageId: 'security',
        targetId: 'security.device-ssh-key',
        label: m.desktop_ssh_key_device_section,
        description: m.desktop_ssh_key_section_description,
        keywords: 'ssh key github gitlab bitbucket codeberg azure devops gitea public key id_ed25519 id_rsa openssh',
    },
    {
        id: 'source-control.commit-author',
        pageId: 'source-control',
        targetId: 'source-control.commit-author',
        label: m.desktop_commit_author,
        description: m.desktop_commit_author_form_description,
        keywords: 'git identity user.name user.email name email committer',
    },
    {
        id: 'source-control.git-text-provider',
        pageId: 'source-control',
        targetId: 'source-control.git-text-provider',
        label: m.desktop_settings_extra_git_text_provider,
        description:
            m.desktop_settings_extra_generate_sends_changes_to_this_provider_for_commit_messages_and_pull_request_descriptions,
    },
    {
        id: 'source-control.pr-attribution',
        pageId: 'source-control',
        targetId: 'source-control.pr-attribution',
        label: m.desktop_settings_extra_clowdy_attribution,
        description: m.desktop_settings_attribution_desc,
        keywords: 'co-authored trailer pr commit',
    },
    {
        id: 'source-control.auto-sync',
        pageId: 'source-control',
        targetId: 'source-control.auto-sync',
        label: m.desktop_settings_extra_sync_after_commit_and_merge,
        description: m.desktop_git_sync_after_branch_actions,
    },
    {
        id: 'source-control.smart-mode',
        pageId: 'source-control',
        targetId: 'source-control.smart-mode',
        label: m.desktop_git_smart_mode,
        description: m.desktop_git_smart_mode_description,
    },
    {
        id: 'source-control.auto-update',
        pageId: 'source-control',
        targetId: 'source-control.auto-update',
        label: m.desktop_git_auto_update,
        description: m.desktop_git_auto_update_description,
        options: () => [
            m.desktop_git_auto_update_off(),
            m.desktop_git_auto_update_15m(),
            m.desktop_git_auto_update_30m(),
            m.desktop_git_auto_update_1h(),
            m.desktop_git_auto_update_4h(),
            m.desktop_git_auto_update_24h(),
        ],
        keywords: 'background sync auto update frequency interval fetch merge worktree',
    },
    {
        id: 'source-control.collapse-diffs',
        pageId: 'source-control',
        targetId: 'source-control.collapse-diffs',
        label: m.desktop_settings_extra_collapse_diffs_by_default,
        description: m.desktop_settings_extra_show_file_headers_when_you_open_changes,
    },
    {
        id: 'source-control.hide-viewed',
        pageId: 'source-control',
        targetId: 'source-control.hide-viewed',
        label: m.desktop_settings_extra_hide_viewed_files_by_default,
        description: m.desktop_settings_extra_leave_files_you_marked_as_viewed_out_of_the_list_when_you_open_changes,
    },
    {
        id: 'source-control.wrap-lines',
        pageId: 'source-control',
        targetId: 'source-control.wrap-lines',
        label: m.desktop_settings_extra_wrap_lines_by_default,
        description: m.desktop_settings_extra_wrap_long_lines_in_diffs_when_you_open_changes,
    },

    // Worktrees
    {
        id: 'worktrees.new-chat-worktree',
        pageId: 'worktrees',
        targetId: 'worktrees.new-chat-worktree',
        label: m.desktop_settings_extra_new_chat_worktree,
        description: m.desktop_settings_extra_where_the_new_chat_button_and_shortcut_start_a_chat,
        options: () => [
            m.desktop_last_used(),
            m.desktop_settings_worktree_current_chat(),
            m.desktop_settings_worktree_folder_checkout(),
            m.desktop_settings_worktree_chat_new(),
        ],
    },
    {
        id: 'worktrees.start-from',
        pageId: 'worktrees',
        targetId: 'worktrees.start-from',
        label: m.desktop_settings_copy_start_from,
        description: m.desktop_settings_extra_branch_for_new_worktrees_including_those_created_by_agents,
        options: () => [m.desktop_settings_worktree_default_checkout(), m.desktop_default_branch()],
        keywords: 'base branch default checkout main worktree',
    },
    {
        id: 'worktrees.auto-cleanup',
        pageId: 'worktrees',
        targetId: 'worktrees.auto-cleanup',
        label: m.desktop_settings_worktree_cleanup,
        description: m.desktop_settings_worktree_cleanup_description,
        options: () => [
            m.desktop_settings_worktree_cleanup_off(),
            m.desktop_settings_worktree_cleanup_1h(),
            m.desktop_settings_worktree_cleanup_12h(),
            m.desktop_settings_worktree_cleanup_1d(),
            m.desktop_settings_worktree_cleanup_3d(),
            m.desktop_settings_worktree_cleanup_7d(),
        ],
        keywords: 'clean cleanup auto remove prune idle archived worktree branch',
    },
    {
        id: 'worktrees.branch-prefix',
        pageId: 'worktrees',
        targetId: 'worktrees.branch-prefix',
        label: m.desktop_settings_extra_branch_prefix,
    },
    {
        id: 'worktrees.spaces',
        pageId: 'worktrees',
        targetId: 'worktrees.spaces',
        label: m.desktop_settings_extra_spaces_and_folders,
        description: m.desktop_settings_extra_choose_a_space_to_manage_its_worktrees_and_set_up_individual_folders,
    },

    // Cloud & Devices (Machines)
    {
        id: 'machines.this-device',
        pageId: 'machines',
        targetId: 'machines.this-device',
        label: m.desktop_connections_this_device,
        when: context => !context.cloudOnly,
    },
    {
        id: 'machines.remote-access',
        pageId: 'machines',
        targetId: 'machines.remote-access',
        label: m.desktop_connections_remote_access,
        description: m.desktop_connections_remote_access_clients,
        keywords: 'tailscale pair relay',
        when: context => !context.cloudOnly && context.hasRemoteAccess !== false,
    },
    {
        id: 'machines.work-place',
        pageId: 'machines',
        targetId: 'machines.work-place',
        label: m.desktop_work_place_title,
        description: m.desktop_work_place_description,
        keywords: 'remote ssh host server thin client',
        when: context => context.hasWorkPlace !== false,
        options: () => [m.desktop_work_place_all(), m.desktop_work_place_local(), m.desktop_work_place_remote()],
    },
    {
        id: 'machines.sleep-mode',
        pageId: 'machines',
        targetId: 'machines.sleep-mode',
        label: m.desktop_settings_copy_sleep_mode,
        description: m.desktop_settings_sleep_prevent_desc,
        options: () => [
            m.desktop_settings_copy_allow_sleep(),
            m.desktop_settings_copy_keep_awake_while_agents_work(),
            m.desktop_settings_copy_always_keep_awake(),
        ],
        keywords: 'awake caffeinate power',
    },
    {
        id: 'machines.database',
        pageId: 'machines',
        targetId: 'machines.database',
        label: m.desktop_settings_extra_database,
        keywords: 'sqlite compact vacuum maintenance',
    },

    // Account
    {
        id: 'account.cloud',
        pageId: 'account',
        targetId: 'account.cloud',
        label: () => CLOUD_BACKEND_NAME,
        description: m.desktop_connections_sync_your_spaces_and_access_your_machines_from_anywhere,
        keywords: 'cloud self-hosted server sign in sign out',
        when: context => context.hasCloud !== false,
    },
    {
        id: 'account.profile',
        pageId: 'account',
        targetId: 'account.profile',
        label: m.web_profile,
        keywords: 'avatar name',
        when: context => context.hasWebAuth !== false,
    },
    {
        id: 'account.email',
        pageId: 'account',
        targetId: 'account.email',
        label: m.web_email,
        description: m.web_your_verified_email_is_used_for_account_recovery,
        when: context => context.hasWebAuth !== false,
    },
    {
        id: 'account.security',
        pageId: 'account',
        targetId: 'account.security',
        label: m.web_account_and_security,
        keywords: 'email password sign in',
        when: context => context.hasWebAuth !== false,
    },
    {
        id: 'account.sessions',
        pageId: 'account',
        targetId: 'account.sessions',
        stack: () => [{ id: 'sessions', label: m.web_active_sessions() }],
        label: m.web_active_sessions,
        description: m.web_devices_that_can_access_your_account,
        when: context => context.hasWebAuth !== false,
    },

    // Providers
    {
        id: 'providers.clis',
        pageId: 'providers',
        targetId: 'providers.clis',
        label: m.desktop_settings_copy_provider_clis,
        keywords: 'agent claude codex gemini custom',
    },

    // Delegation
    {
        id: 'delegation.roles',
        pageId: 'delegation',
        targetId: 'delegation.roles',
        label: m.desktop_settings_copy_thread_roles,
        keywords: 'research code review advisor design',
    },
    {
        id: 'delegation.limits',
        pageId: 'delegation',
        targetId: 'delegation.limits',
        label: m.desktop_settings_copy_delegation_limits,
    },
    {
        id: 'delegation.maxRuns',
        pageId: 'delegation',
        targetId: 'delegation.maxRuns',
        label: m.desktop_settings_delegation_parallel_runs,
        description: m.desktop_settings_delegation_parallel_runs_desc,
        keywords: 'concurrency concurrent free slot queue',
    },
    {
        id: 'delegation.maxRunsPerProvider',
        pageId: 'delegation',
        targetId: 'delegation.maxRunsPerProvider',
        label: m.desktop_settings_delegation_parallel_runs_per_provider,
        description: m.desktop_settings_delegation_parallel_runs_per_provider_desc,
        keywords: 'concurrency concurrent free slot queue',
    },
    {
        id: 'delegation.maxActiveThreads',
        pageId: 'delegation',
        targetId: 'delegation.maxActiveThreads',
        label: m.desktop_settings_delegation_active_threads,
        description: m.desktop_settings_delegation_active_threads_desc,
    },
    {
        id: 'delegation.maxThreads',
        pageId: 'delegation',
        targetId: 'delegation.maxThreads',
        label: m.desktop_settings_delegation_total_threads,
        description: m.desktop_settings_delegation_total_threads_desc,
    },
    {
        id: 'delegation.maxThreadDepth',
        pageId: 'delegation',
        targetId: 'delegation.maxThreadDepth',
        label: m.desktop_settings_delegation_depth,
        description: m.desktop_settings_delegation_depth_desc,
    },
    {
        id: 'delegation.concurrent-workers',
        pageId: 'delegation',
        targetId: 'delegation.concurrent-workers',
        label: m.desktop_settings_copy_concurrent_workers,
        description: m.desktop_settings_copy_workers_each_new_workflow_can_run_at_once,
    },
    {
        id: 'delegation.model-usage',
        pageId: 'delegation',
        targetId: 'delegation.model-usage',
        label: m.desktop_settings_copy_model_usage,
    },
    {
        id: 'delegation.prefer-parent-provider',
        pageId: 'delegation',
        targetId: 'delegation.prefer-parent-provider',
        label: m.desktop_settings_copy_prefer_same_provider_as_parent_chat,
    },
    {
        id: 'delegation.reduce-usage-at',
        pageId: 'delegation',
        targetId: 'delegation.reduce-usage-at',
        label: m.desktop_settings_copy_reduce_usage_at,
        description: m.desktop_settings_copy_choose_models_less_often_as_their_provider_quota_fills_up,
    },
    {
        id: 'delegation.stop-usage-at',
        pageId: 'delegation',
        targetId: 'delegation.stop-usage-at',
        label: m.desktop_settings_copy_stop_usage_at,
        description: m.desktop_settings_copy_do_not_choose_a_model_whose_provider_quota_reaches_this_level,
    },
    {
        id: 'delegation.clowdy-workflows',
        pageId: 'delegation',
        targetId: 'delegation.clowdy-workflows',
        label: m.desktop_settings_copy_clowdy_workflows,
        description: m.desktop_settings_copy_allow_agents_to_start_workflows_coordinated_by_clowdy,
    },
    {
        id: 'delegation.native-workflows',
        pageId: 'delegation',
        targetId: 'delegation.native-workflows',
        label: m.desktop_settings_copy_native_workflows,
        description: m.desktop_settings_copy_allow_supported_agents_to_start_native_workflows_within_a_run,
    },
    {
        id: 'delegation.native-subagents',
        pageId: 'delegation',
        targetId: 'delegation.native-subagents',
        label: m.desktop_settings_copy_native_subagents,
        description: m.desktop_settings_copy_allow_supported_agents_to_start_subagents_within_a_run,
    },

    // Skills
    {
        id: 'skills.enable-system',
        pageId: 'skills',
        targetId: 'skills.enable-system',
        label: m.desktop_settings_copy_enable_system_skills,
        description: m.desktop_settings_copy_changes_apply_to_new_agent_sessions,
    },
    {
        id: 'skills.recommended',
        pageId: 'skills',
        targetId: 'skills.recommended',
        label: m.desktop_settings_copy_recommended_skills,
        description: m.desktop_briefback_desc,
        options: () => ['Briefback'],
    },
    {
        id: 'skills.custom',
        pageId: 'skills',
        targetId: 'skills.custom',
        label: m.desktop_settings_extra_skills,
    },

    // Memory
    {
        id: 'memory.use',
        pageId: 'memory',
        targetId: 'memory.use',
        label: m.desktop_memory_use,
        description: m.desktop_memory_use_description,
    },
    {
        id: 'memory.notes',
        pageId: 'memory',
        targetId: 'memory.notes',
        label: m.desktop_memory_notes,
    },

    // MCPs
    {
        id: 'mcp.servers',
        pageId: 'mcp',
        targetId: 'mcp.servers',
        label: m.desktop_settings_copy_clowdy_mcp_servers,
    },
    {
        id: 'mcp.configs',
        pageId: 'mcp',
        targetId: 'mcp.configs',
        label: m.desktop_settings_copy_provider_config_files,
    },

    // Security
    {
        id: 'security.ssh-keys',
        pageId: 'security',
        targetId: 'security.ssh-keys',
        label: m.desktop_ssh_share,
        description: m.desktop_ssh_share_description,
        keywords: 'secretive 1password yubikey agent forward sign touch id',
        when: context => context.hasSshKeys === true && !context.isPhoneSshKeys,
    },
    {
        id: 'security.ssh-keys-phone',
        pageId: 'security',
        targetId: 'security.ssh-keys',
        label: m.desktop_ssh_share_phone,
        description: m.desktop_ssh_share_phone_description,
        keywords:
            'agent forward sign public key face id touch id fingerprint biometrics secure enclave strongbox keystore',
        when: context => context.hasSshKeys === true && context.isPhoneSshKeys === true,
    },
    {
        id: 'system-access.accessibility',
        pageId: 'security',
        targetId: 'system-access.accessibility',
        label: m.desktop_settings_copy_accessibility,
        description: m.desktop_settings_extra_lets_computer_control_interact_with_apps,
        when: context => context.isDarwin !== false,
    },
    {
        id: 'system-access.screen',
        pageId: 'security',
        targetId: 'system-access.screen',
        label: m.desktop_settings_copy_screen_recording,
        description: m.desktop_settings_extra_lets_computer_control_capture_screenshots,
        when: context => context.isDarwin !== false,
    },
    {
        id: 'system-access.microphone',
        pageId: 'security',
        targetId: 'system-access.microphone',
        label: m.desktop_settings_copy_microphone,
        description: m.desktop_settings_extra_lets_voice_dictation_record_audio_on_this_computer,
        when: context => context.isDarwin !== false,
    },
    {
        id: 'system-access.notifications',
        pageId: 'security',
        targetId: 'system-access.notifications',
        label: m.desktop_notifications,
        when: context => context.isDarwin !== false,
    },
    {
        id: 'system-access.disk',
        pageId: 'security',
        targetId: 'system-access.disk',
        label: m.desktop_settings_copy_full_disk_access,
        description: m.desktop_settings_extra_may_be_needed_to_import_safari_data,
        when: context => context.isDarwin !== false,
    },

    // Usage
    {
        id: 'usage.activity',
        pageId: 'usage',
        targetId: 'usage.activity',
        label: m.desktop_usage,
        description: m.desktop_usage_description,
        options: () => [
            m.desktop_usage_tokens(),
            m.desktop_usage_cost(),
            m.desktop_usage_pull_requests(),
            m.desktop_workspace_chats(),
            m.desktop_usage_messages(),
            m.desktop_usage_runs(),
            'Worktrees',
        ],
        keywords: 'statistics stats chart graph analytics spend money price pr',
    },
    {
        id: 'usage.sync',
        pageId: 'usage',
        targetId: 'usage.sync',
        label: () => m.desktop_usage_sync({ name: CLOUD_BACKEND_NAME }),
        description: m.desktop_usage_sync_description,
        keywords: 'privacy cloud statistics devices',
    },

    // About
    {
        id: 'about.repository',
        pageId: 'about',
        targetId: 'about.repository',
        label: m.desktop_settings_copy_repository,
        description: m.desktop_settings_extra_source_code_issues_and_stars,
        keywords: 'github source',
    },
    {
        id: 'about.download',
        pageId: 'about',
        targetId: 'about.download',
        label: m.desktop_settings_copy_download,
        description: m.desktop_settings_extra_the_installers_of_the_latest_release,
    },
    {
        id: 'about.license',
        pageId: 'about',
        targetId: 'about.license',
        label: m.desktop_settings_copy_license,
        keywords: 'apache',
    },
    {
        id: 'about.updates',
        pageId: 'about',
        targetId: 'about.updates',
        label: m.desktop_settings_copy_updates,
        options: () => [
            m.desktop_settings_extra_clowdy_app(),
            m.desktop_settings_about_daemon(),
            m.desktop_settings_copy_update_ready(),
            m.desktop_settings_copy_daemon_update(),
        ],
        keywords: 'version check update',
    },
    {
        id: 'about.release-channel',
        pageId: 'about',
        targetId: 'about.release-channel',
        label: m.desktop_settings_release_channel,
        description: m.desktop_settings_release_channel_description,
        options: () => ['Stable', 'Canary'],
        keywords: 'stable canary dev account devices linux servers',
        when: context => context.hasReleaseChannel !== false,
    },
    {
        id: 'about.licenses',
        pageId: 'about',
        targetId: 'about.licenses',
        label: m.desktop_settings_copy_open_source_licenses,
        description: m.desktop_settings_extra_the_libraries_fonts_and_icons_clowdy_is_built_with,
        keywords: 'credits third party',
    },
];

export function buildDynamicSettingsEntries({
    agents,
    spaces,
}: {
    agents?: readonly AgentInfo[];
    spaces?: ReadonlyArray<{ id: string; name: string }>;
}): SettingsSearchEntry[] {
    const dynamic: SettingsSearchEntry[] = [];

    for (const group of groupHelpEntries(shortcutEntries())) {
        for (const { command } of group.entries) {
            dynamic.push({
                id: `shortcut.${command.id}`,
                pageId: 'shortcuts',
                targetId: `shortcut.${command.id}`,
                label: () => command.title,
                keywords: `shortcut hotkey keybinding ${group.name}`,
            });
        }
    }

    if (agents) {
        const usableAgents = agents.filter(isUsableProvider);
        if (usableAgents.length > 0) {
            dynamic.push({
                id: 'chat.default-agent',
                pageId: 'chat',
                label: m.desktop_settings_extra_agent,
                options: () => usableAgents.map(agent => agent.name),
            });
            dynamic.push({
                id: 'source-control.git-text-provider',
                pageId: 'source-control',
                label: m.desktop_settings_extra_git_text_provider,
                options: () => usableAgents.map(agent => agent.name),
            });
        }
        const titleAgents = usableAgents.filter(agent => agent.chatTitles);
        if (titleAgents.length > 0) {
            dynamic.push({
                id: 'chat.title-provider',
                pageId: 'chat',
                label: m.desktop_settings_copy_title_provider,
                options: () => titleAgents.map(agent => agent.name),
            });
        }
        const imageAgents = usableAgents.filter(agent => agent.imageGeneration);
        if (imageAgents.length > 0) {
            dynamic.push({
                id: 'chat.image-provider',
                pageId: 'chat',
                label: m.desktop_settings_image_provider,
                options: () => imageAgents.map(agent => agent.name),
            });
            dynamic.push({
                id: 'chat.image-fallback',
                pageId: 'chat',
                label: m.desktop_settings_image_fallback,
                options: () => imageAgents.map(agent => agent.name),
            });
        }
        for (const agent of agents) {
            dynamic.push({
                id: `provider.${agent.id}`,
                pageId: 'providers',
                targetId: `provider.${agent.id}`,
                label: () => agent.name,
                keywords: `provider cli agent ${agent.id}`,
            });
        }
    }

    if (spaces) {
        for (const space of spaces) {
            dynamic.push({
                id: `space.${space.id}`,
                pageId: 'projects',
                stack: () => [{ id: space.id, label: space.name }],
                label: () => space.name,
                keywords: 'space project folder',
            });
        }
    }

    return dynamic;
}

export function searchSettings(
    query: string,
    pages: readonly SettingsSearchPageMeta[],
    dynamicEntries: readonly SettingsSearchEntry[] = [],
    context: SettingsSearchContext = {}
): SettingsSearchResult[] {
    const normalized = query.trim().toLowerCase();

    if (!normalized) {
        return [];
    }

    const tokens = normalized.split(/\s+/).filter(Boolean);
    const pageOrder = new Map<string, number>();
    const pageById = new Map<string, SettingsSearchPageMeta>();

    for (const [index, page] of pages.entries()) {
        pageOrder.set(page.id, index);
        pageById.set(page.id, page);
    }

    const pageEntries: SettingsSearchEntry[] = pages.map(page => ({
        id: `page.${page.id}`,
        pageId: page.id,
        label: () => page.label,
        keywords: page.group,
    }));

    const staticIds = new Set(STATIC_ENTRIES.map(entry => entry.id));
    const optionOverrides = new Map<string, string[]>();
    const extraDynamic: SettingsSearchEntry[] = [];

    for (const entry of dynamicEntries) {
        if (staticIds.has(entry.id)) {
            const extra = entry.options?.();
            if (extra?.length) {
                optionOverrides.set(entry.id, [...(optionOverrides.get(entry.id) ?? []), ...extra]);
            }
        } else {
            extraDynamic.push(entry);
        }
    }

    const scored: Array<{ result: SettingsSearchResult; score: number; pageRank: number; order: number }> = [];
    const allEntries = [...pageEntries, ...STATIC_ENTRIES, ...extraDynamic];

    for (const [order, entry] of allEntries.entries()) {
        const page = pageById.get(entry.pageId);

        if (!page || (entry.when && !entry.when(context))) {
            continue;
        }

        const label = entry.label();
        const labelLower = label.toLowerCase();
        const pageLabelLower = page.label.toLowerCase();
        const descriptionLower = entry.description?.().toLowerCase() ?? '';
        const keywordsLower = entry.keywords?.toLowerCase() ?? '';
        const optionLabels = [...(entry.options?.() ?? []), ...(optionOverrides.get(entry.id) ?? [])];
        const optionsLower = optionLabels.map(option => option.toLowerCase()).join(' ');
        const haystack = `${labelLower} ${pageLabelLower} ${descriptionLower} ${keywordsLower} ${optionsLower}`;

        if (!tokens.every(token => haystack.includes(token))) {
            continue;
        }

        const matchedOption = optionLabels.find(option => {
            const lower = option.toLowerCase();
            return tokens.every(token => lower.includes(token));
        });

        const stack = entry.stack?.();
        const isPageEntry = !entry.targetId && !stack;
        let score = 5;

        if (labelLower.startsWith(normalized)) {
            score = 0;
        } else if (labelLower.includes(normalized)) {
            score = 1;
        } else if (tokens.every(token => labelLower.includes(token))) {
            score = 2;
        } else if (matchedOption) {
            score = 3;
        } else if (pageLabelLower.includes(normalized)) {
            score = 4;
        }

        scored.push({
            result: {
                id: entry.id,
                label,
                subtitle: isPageEntry
                    ? (page.group ?? page.label)
                    : score === 3 && matchedOption
                      ? `${page.label}: ${matchedOption}`
                      : page.label,
                pageId: entry.pageId,
                icon: page.icon,
                targetId: entry.targetId,
                stack,
            },
            score,
            pageRank: pageOrder.get(entry.pageId) ?? Number.MAX_SAFE_INTEGER,
            order,
        });
    }

    scored.sort((a, b) => a.score - b.score || a.pageRank - b.pageRank || a.order - b.order);

    return scored.map(item => item.result);
}
