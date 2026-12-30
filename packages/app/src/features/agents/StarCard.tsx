import { Button } from '@clowdy/components/Button';
import { Text } from '@clowdy/components/Text';
import { GITHUB_URL } from '@clowdy/constants';
import * as m from '@clowdy/i18n/messages';
import { Close } from '@clowdy/icons/14';
import { Github } from '@clowdy/icons/logo';
import { openExternalUrl } from '@clowdy/lib/externalLink';
import { observer } from 'mobx-react-lite';

import { useProjectState, useRootStore } from '../../stores';
import styles from './SidebarCard.module.css';
import { starCardDue, starCardPreferences } from './starCardState';

/**
 * The card at the bottom of the chat list that asks for a star on GitHub: once, after the person has been using Clowdy a while (`starCardDue`). The button opens the repository
 * and the cross only shuts the card; both close it for good (`starCardPreferences`).
 */
export const StarCard = observer(function StarCard() {
    const root = useRootStore();
    const project = useProjectState();

    // The projects and the chats are read only while the card is open: a closed card follows nothing but its flag, so a chat changing does not draw it again.
    if (
        starCardPreferences.dismissed ||
        !starCardDue({ projects: root.projects, chats: project.chatList, now: Date.now() })
    )
        return null;

    return (
        // Not an `aside`: the list is one, and a complementary landmark inside another is flagged by accessibility checkers.
        <section className={styles.card} aria-label={m.desktop_conversation_star_on_github()}>
            <div className={styles.header}>
                <Text variant="sm" weight="medium">
                    {m.desktop_conversation_enjoying_clowdy()}
                </Text>
                <Button
                    variant="filling"
                    size="xs"
                    iconOnly
                    aria-label={m.desktop_conversation_close()}
                    onPress={() => starCardPreferences.dismiss()}
                >
                    <Close />
                </Button>
            </div>
            <Text variant="sm" color="secondary">
                {m.desktop_conversation_github_star_help()}
            </Text>
            <Button
                variant="filled"
                color="contrast"
                size="sm"
                className={styles.action}
                onPress={() => {
                    // The same way a link opens, through the window's open handler, which hands it to the browser: the card goes with the press, and a link that left with it would not open.
                    openExternalUrl(GITHUB_URL, { features: 'noreferrer' });
                    starCardPreferences.dismiss();
                }}
            >
                <Github size={14} />
                {m.desktop_conversation_star_on_github()}
            </Button>
        </section>
    );
});
