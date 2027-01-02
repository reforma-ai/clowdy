import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { use } from 'react';

import { UserAvatar } from '../features/backends/UserAvatar';
import styles from './AuthorLine.module.css';
import { StreamLinksContext } from './StreamLinks';

import type { MessageAuthor } from '@clowdy/protocol';

/** The person who wrote a message, or answered a question, in a chat several people write in. Nothing for the person here: their own messages need no name. */
export function AuthorLine({ author, answered = false }: { author: MessageAuthor; answered?: boolean }) {
    const person = use(StreamLinksContext).personOf?.(author.userId);

    if (person?.isMe) return null;

    return (
        <div className={styles.author} data-slot="message-author">
            <UserAvatar userId={author.userId} avatar={person?.avatar} size="xxs" rounded />
            <Text variant="xs" color="secondary" className={styles.name}>
                {answered ? m.stream_answered_by({ name: author.name }) : author.name}
            </Text>
        </div>
    );
}
