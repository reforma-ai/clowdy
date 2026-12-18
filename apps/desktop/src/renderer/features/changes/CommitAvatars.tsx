import { Avatar } from '@clowdy/components/Avatar';
import { AiStar } from '@clowdy/icons/14';
import { Claude, Openai } from '@clowdy/icons/logo';
import { observer } from 'mobx-react-lite';

import { usePlaceTransport } from '../../daemon/usePlaceTransport';
import styles from './CommitAvatars.module.css';
import { gitAvatarsOf } from './gitAvatars';

import type { GitCommit, GitCommitAuthor } from '@clowdy/protocol';

const MAX_SHOWN_AVATARS = 3;

function initials(name: string): string {
    const parts = name.trim().split(/\s+/).filter(Boolean);
    if (parts.length === 0) return '?';
    if (parts.length === 1) return parts[0]!.slice(0, 2).toUpperCase();
    return `${parts[0]![0] ?? ''}${parts[parts.length - 1]![0] ?? ''}`.toUpperCase();
}

export function commitAuthorsOf(commit: Pick<GitCommit, 'author' | 'authorEmail' | 'coAuthors'>): GitCommitAuthor[] {
    return [
        { name: commit.author, ...(commit.authorEmail !== undefined && { email: commit.authorEmail }) },
        ...(commit.coAuthors ?? []),
    ];
}

export function formatCommitAuthors(commit: Pick<GitCommit, 'author' | 'authorEmail' | 'coAuthors'>): string {
    return commitAuthorsOf(commit)
        .map(person => person.name)
        .filter(Boolean)
        .join(', ');
}

function builtInMark(person: GitCommitAuthor) {
    const email = person.email?.trim().toLowerCase();
    const name = person.name.trim().toLowerCase();
    if (email === 'noreply@clowdy.app' || name === 'clowdy') {
        return (
            <span className={styles.clowdyMark} aria-hidden="true">
                <AiStar size={9} />
            </span>
        );
    }
    if (email === 'noreply@anthropic.com' || name.startsWith('claude')) {
        return <Claude size={10} aria-hidden="true" />;
    }
    if (email === 'noreply@openai.com' || name.includes('codex')) {
        return <Openai size={10} aria-hidden="true" />;
    }
    return undefined;
}

/** Stacked 14px circular avatars for a commit's author and co-authors. */
export const CommitAvatars = observer(function CommitAvatars({
    commit,
}: {
    commit: Pick<GitCommit, 'author' | 'authorEmail' | 'coAuthors'>;
}) {
    const transport = usePlaceTransport();
    const avatars = gitAvatarsOf(transport);
    const people = commitAuthorsOf(commit).slice(0, MAX_SHOWN_AVATARS);

    return (
        <span className={styles.stack} aria-hidden="true">
            {people.map((person, index) => {
                const mark = builtInMark(person);
                if (
                    mark &&
                    (person.email?.toLowerCase() === 'noreply@clowdy.app' || person.name.toLowerCase() === 'clowdy')
                ) {
                    return (
                        <span key={`${person.name}-${person.email ?? index}`} className={styles.item}>
                            {mark}
                        </span>
                    );
                }

                const src = avatars.src(person.email);
                return (
                    <span key={`${person.name}-${person.email ?? index}`} className={styles.item}>
                        <Avatar size="xxs" rounded src={src} fallback={mark ?? initials(person.name)} />
                    </span>
                );
            })}
        </span>
    );
});
