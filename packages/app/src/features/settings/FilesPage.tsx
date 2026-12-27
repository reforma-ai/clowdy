import { ListBoxItem } from '@clowdy/components/List';
import { Select } from '@clowdy/components/Select';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Switch } from '@clowdy/components/Switch';
import * as m from '@clowdy/i18n/messages';

import { commandPresses, PressesHotkey } from '../../hotkeys';
import { treeLayout } from '../files';
import { SHOW_HIDDEN_KEYS } from '../files/filesCommands';
import { AppIcon, chosenApp, openWithPreferences, useOpenApps } from '../openWith';

import type { OpenApp, OpenPathApp } from '../../bridge/bridge';

/** A program list of a row; the row names it. */
function AppSelect({
    kind,
    apps,
    selectedId,
    onSelect,
}: {
    kind: OpenPathApp['kind'];
    apps: readonly OpenApp[];
    selectedId: string | undefined;
    onSelect: (id: string) => void;
}) {
    const selected = chosenApp(apps, selectedId);

    return (
        <Select
            size="sm"
            placeholder={m.desktop_settings_copy_none_found()}
            icon={selected && <AppIcon app={selected} kind={kind} />}
            isDisabled={apps.length === 0}
            items={apps}
            selectedKey={selected?.id ?? null}
            onSelectionChange={(key: unknown) => typeof key === 'string' && onSelect(key)}
        >
            {app => <ListBoxItem id={app.id} text={app.name} icon={<AppIcon app={app} kind={kind} />} />}
        </Select>
    );
}

/**
 * Settings > Files: how the file tree of the side panel shows a folder, and the programs that open a folder, from the line under the message box of a chat.
 * Only the programs this computer has are offered, the first of each list until the person picks another; a page outside the desktop app finds none.
 */
export function FilesPage() {
    const apps = useOpenApps();

    return (
        <SettingsLayout.Page
            description={m.desktop_settings_copy_choose_how_files_are_shown_and_the_programs_that_open_your_folders()}
        >
            <SettingsLayout.Section title={m.common_file_tree()} searchId="files.file-tree">
                <SettingsLayout.Card>
                    <SettingsLayout.Row
                        searchId="files.show-hidden"
                        title={m.common_show_hidden_files()}
                        description={m.desktop_settings_copy_files_that_start_with_a_dot_and_node_modules()}
                    >
                        <PressesHotkey presses={commandPresses({ keys: SHOW_HIDDEN_KEYS })} />
                        <Switch
                            size="sm"
                            isSelected={treeLayout.showHidden}
                            onChange={show => treeLayout.setShowHidden(show)}
                        />
                    </SettingsLayout.Row>
                </SettingsLayout.Card>
            </SettingsLayout.Section>
            <SettingsLayout.Section title={m.desktop_settings_copy_open_with()} searchId="files.open-with">
                <SettingsLayout.Card divided>
                    <SettingsLayout.Row
                        searchId="files.default-ide"
                        title={m.desktop_settings_copy_default_ide()}
                        description={m.desktop_settings_copy_the_editor_that_opens_a_folder_as_a_workspace()}
                        controlWidth
                    >
                        <AppSelect
                            kind="editor"
                            apps={apps.editors}
                            selectedId={openWithPreferences.editor}
                            onSelect={id => openWithPreferences.setEditor(id)}
                        />
                    </SettingsLayout.Row>
                    <SettingsLayout.Row
                        searchId="files.default-file-manager"
                        title={m.desktop_settings_copy_default_file_manager()}
                        description={m.desktop_settings_copy_the_program_that_shows_a_folder_with_the_rest_of_your_files()}
                        controlWidth
                    >
                        <AppSelect
                            kind="fileManager"
                            apps={apps.fileManagers}
                            selectedId={openWithPreferences.fileManager}
                            onSelect={id => openWithPreferences.setFileManager(id)}
                        />
                    </SettingsLayout.Row>
                    <SettingsLayout.Row
                        searchId="files.default-terminal"
                        title={m.desktop_settings_copy_default_terminal()}
                        description={m.desktop_settings_copy_the_terminal_that_opens_a_shell_in_a_folder()}
                        controlWidth
                    >
                        <AppSelect
                            kind="terminal"
                            apps={apps.terminals}
                            selectedId={openWithPreferences.terminal}
                            onSelect={id => openWithPreferences.setTerminal(id)}
                        />
                    </SettingsLayout.Row>
                </SettingsLayout.Card>
            </SettingsLayout.Section>
        </SettingsLayout.Page>
    );
}
