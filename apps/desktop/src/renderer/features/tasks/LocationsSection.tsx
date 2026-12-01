import { Button } from '@clowdy/components/Button';
import { Text } from '@clowdy/components/Text';
import { useEffect, useState } from 'react';

import { useProjectState, useProjectUi, useRootStore } from '../../stores';
import { openChat } from '../chats/archiveChat';
import { None, Section } from './DetailSections';
import styles from './LocationsSection.module.css';

import type { Task, TaskLocationState } from '@clowdy/protocol';

/** Refuse old or malformed values as well as newly supplied URLs. */
export function safePullRequestUrl(value: string | undefined): string | undefined {
    if (!value) return undefined;
    try {
        const url = new URL(value);
        return url.protocol === 'https:' && url.hostname && !url.username && !url.password ? url.href : undefined;
    } catch {
        return undefined;
    }
}

export function LocationsSection({ task }: { task: Task }) {
    const root = useRootStore();
    const project = useProjectState();
    const ui = useProjectUi();
    const [states, setStates] = useState<TaskLocationState[]>([]);
    const locations = task.locations ?? [];
    const identity = JSON.stringify(locations.map(location => [location.id, location.path]));

    useEffect(() => {
        let active = true;
        let sequence = 0;
        const refresh = () => {
            const current = ++sequence;
            root.transport.getTaskDetail(task.id).then(
                detail => {
                    if (active && current === sequence) setStates(detail.locationStates ?? []);
                },
                () => {
                    if (active && current === sequence) setStates([]);
                }
            );
        };
        setStates([]);
        refresh();
        window.addEventListener('focus', refresh);
        const timer = window.setInterval(refresh, 10000);
        return () => {
            active = false;
            window.clearInterval(timer);
            window.removeEventListener('focus', refresh);
        };
    }, [root.transport, task.id, identity]);

    return (
        <Section title="Work locations" count={locations.length}>
            {locations.length === 0 ? (
                <None>No current work locations</None>
            ) : (
                <div className={styles.locations}>
                    {locations.map(location => {
                        const state = states.find(item => item.id === location.id && item.path === location.path);
                        const chat = project.chats.get(location.chatId);
                        const url = safePullRequestUrl(location.prUrl);
                        return (
                            <div className={styles.location} key={location.id}>
                                <Text>
                                    {state?.branch
                                        ? state.detached
                                            ? `Detached at ${state.branch}`
                                            : state.branch
                                        : 'Checkout unavailable'}
                                </Text>
                                <div className={styles.actions}>
                                    {chat ? (
                                        <Button
                                            size="xs"
                                            variant="bordered"
                                            onPress={() => void openChat(root, project, ui, chat.id)}
                                        >
                                            {chat.title}
                                        </Button>
                                    ) : (
                                        <Text color="secondary">Chat unavailable</Text>
                                    )}
                                    {url && (
                                        <Button
                                            size="xs"
                                            variant="bordered"
                                            href={url}
                                            target="_blank"
                                            rel="noreferrer"
                                        >
                                            Open pull request
                                        </Button>
                                    )}
                                    {location.prUrl && !url && (
                                        <Text color="secondary">Pull request link unavailable</Text>
                                    )}
                                </div>
                                <details>
                                    <summary>Checkout path</summary>
                                    <Text wrap="anywhere" select="text">
                                        {location.path}
                                    </Text>
                                </details>
                            </div>
                        );
                    })}
                </div>
            )}
        </Section>
    );
}
