import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Switch } from '@clowdy/components/Switch';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { Lock } from '@clowdy/icons/12';

import { PathText } from '../../../shared/PathText';
import styles from './SkillRow.module.css';
import { tokenLabel } from './skillView';

import type { SkillEntry } from '@clowdy/protocol';

export interface SkillRowProps {
    skill: SkillEntry;
    /** A switch is on its way to the daemon. */
    isPending: boolean;
    isDisabled?: boolean;
    sourceFolder?: string;
    onToggle: (enabled: boolean) => void;
}

/** One skill and its availability, source and estimated cost. */
export function SkillRow({ skill, isPending, isDisabled, sourceFolder, onToggle }: SkillRowProps) {
    const { name, source, description, enabled, path, tokens } = skill;

    return (
        <SettingsLayout.Block as="li" className={styles.row} data-off={!enabled || undefined}>
            <div className={styles.body}>
                <div className={styles.titleLine}>
                    <Text variant="sm" weight="medium" truncate className={styles.name}>
                        {name}
                    </Text>
                </div>
                <Text variant="sm" color="secondary" className={styles.description}>
                    {description}
                </Text>
                {sourceFolder && (
                    <Text variant="xs" color="secondary" className={styles.folder}>
                        {m.desktop_skill_folder()} {sourceFolder}
                    </Text>
                )}
                {path && (
                    <span className={styles.source}>
                        <PathText path={path} variant="xs" color="secondary" />
                    </span>
                )}
            </div>

            <div className={styles.side}>
                <Text
                    variant="xs"
                    color="secondary"
                    className={styles.cost}
                    title={m.desktop_settings_copy_what_this_skill_adds_to_every_run_while_it_is_on()}
                >
                    {tokenLabel(tokens)}
                </Text>
                {source !== 'project' ? (
                    <Switch
                        size="sm"
                        isSelected={enabled}
                        isPending={isPending}
                        isDisabled={isDisabled}
                        aria-label={m.desktop_use_computer({ name: name })}
                        onChange={onToggle}
                    />
                ) : (
                    <span
                        className={styles.lock}
                        role="img"
                        aria-label={m.desktop_settings_copy_always_on()}
                        title={m.desktop_settings_copy_always_on()}
                    >
                        <Lock />
                    </span>
                )}
            </div>
        </SettingsLayout.Block>
    );
}
