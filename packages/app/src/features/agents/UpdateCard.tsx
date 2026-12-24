import { Button } from '@clowdy/components/Button';
import { Text } from '@clowdy/components/Text';
import { GITHUB_URL } from '@clowdy/constants';
import * as m from '@clowdy/i18n/messages';
import { Close } from '@clowdy/icons/14';

import { dismissUpdateOffer } from '../../updateOffer';
import styles from './SidebarCard.module.css';

export function UpdateCard({ onRestart }: { onRestart: () => void }) {
    const title = m.desktop_settings_copy_update_ready();
    return (
        <section className={styles.card} aria-label={title}>
            <div className={styles.header}>
                <Text variant="sm" weight="medium">
                    <span aria-hidden="true">🎉&nbsp;</span>
                    {title}
                </Text>
                <Button
                    variant="filling"
                    size="xs"
                    iconOnly
                    aria-label={m.desktop_conversation_close()}
                    onPress={dismissUpdateOffer}
                >
                    <Close />
                </Button>
            </div>
            <Text variant="sm" color="secondary">
                {m.desktop_update_restart_description()}
            </Text>
            <div className={styles.actions}>
                <Button variant="filled" color="contrast" size="sm" onPress={onRestart}>
                    {m.desktop_settings_about_restart()}
                </Button>
                <Button
                    variant="ghost"
                    size="sm"
                    href={`${GITHUB_URL}/blob/main/CHANGELOG.md`}
                    target="_blank"
                    rel="noreferrer"
                >
                    {m.desktop_update_view_changelog()}
                </Button>
            </div>
        </section>
    );
}
