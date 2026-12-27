import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { useAppLocale } from '@clowdy/i18n/react';
import { Fragment } from 'react';

import { PressesHotkey } from '../../hotkeys';
import { groupHelpEntries, type HelpEntry } from '../../hotkeys/helpEntries';
import { shortcutEntries } from '../../shell/keymap';
import styles from './ShortcutsPage.module.css';

/**
 * Settings > Shortcuts: every command of the app with its keys, in a card for each group. It only informs: there is nothing to change, and a row does nothing when pressed.
 * `?` opens Settings here. The list is the whole keymap (`shortcutEntries`), not the registry, which holds only the commands of the section that is mounted, and Settings takes its place.
 */
export function ShortcutsPage() {
    useAppLocale();
    const groups = groupHelpEntries(shortcutEntries());

    return (
        <SettingsLayout.Page description={m.desktop_settings_extra_the_keys_that_run_commands_in_clowdy()}>
            {groups.map(group => (
                <SettingsLayout.Section key={group.id} title={group.name}>
                    <SettingsLayout.Card divided>
                        {group.entries.map(({ command, sequences }) => (
                            <SettingsLayout.Row
                                key={command.id}
                                searchId={`shortcut.${command.id}`}
                                title={command.title}
                            >
                                <Keys sequences={sequences} />
                            </SettingsLayout.Row>
                        ))}
                    </SettingsLayout.Card>
                </SettingsLayout.Section>
            ))}
        </SettingsLayout.Page>
    );
}

/** The ways to type a command, side by side in one box, so the capsules keep their square size. */
function Keys({ sequences }: { sequences: HelpEntry['sequences'] }) {
    return (
        <span className={styles.keys}>
            {sequences.map((presses, index) => (
                // The alternatives of a command keep their order, so the position is their identity.
                <Fragment key={index}>
                    {index > 0 && (
                        <Text variant="xs" color="secondary">
                            {m.desktop_settings_shortcuts_or()}
                        </Text>
                    )}
                    <PressesHotkey presses={presses} />
                </Fragment>
            ))}
        </span>
    );
}
