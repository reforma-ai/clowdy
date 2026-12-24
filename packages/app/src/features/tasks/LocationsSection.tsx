import { Button } from '@clowdy/components/Button';
import { GridList, GridListItem, RowControls } from '@clowdy/components/List';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { useEffect, useState } from 'react';

import { useProjectState, useProjectUi, useRootStore } from '../../stores';
import { openChat } from '../chats/archiveChat';
import { Section } from './DetailSections';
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

    const transport = root.transportFor({ projectId: project.id });

    useEffect(() => {
        const read = transport.getTaskDetail?.bind(transport);
        if (locations.length === 0 || !read) return;

        let active = true;
        let sequence = 0;
        const refresh = () => {
            const current = ++sequence;
            read(task.id).then(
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
    }, [transport, task.id, identity]);

    if (locations.length === 0) return null;

    return (
        <Section title={m.desktop_workspace_work_locations()} count={locations.length}>
            {
                <GridList aria-label={m.desktop_workspace_work_locations()} className={styles.locations}>
                    {locations.map(location => {
                        const state = states.find(item => item.id === location.id && item.path === location.path);
                        const chat = project.chats.get(location.chatId);
                        const url = safePullRequestUrl(location.prUrl);
                        return (
                            <GridListItem
                                className={styles.location}
                                key={location.id}
                                id={location.id}
                                textValue={location.path}
                                stacked
                            >
                                <div>
                                    <Text>
                                        {state?.branch
                                            ? state.detached
                                                ? `Detached at ${state.branch}`
                                                : state.branch
                                            : 'Checkout unavailable'}
                                    </Text>
                                    <RowControls className={styles.actions}>
                                        {chat ? (
                                            <Button
                                                size="xs"
                                                variant="bordered"
                                                onPress={() => void openChat(root, project, ui, chat.id)}
                                            >
                                                {chat.title}
                                            </Button>
                                        ) : (
                                            <Text color="secondary">{m.desktop_workspace_chat_unavailable()}</Text>
                                        )}
                                        {url && (
                                            <Button
                                                size="xs"
                                                variant="bordered"
                                                href={url}
                                                target="_blank"
                                                rel="noreferrer"
                                            >
                                                {m.desktop_task_open_pull_request()}
                                            </Button>
                                        )}
                                        {location.prUrl && !url && (
                                            <Text color="secondary">
                                                {m.desktop_workspace_pull_request_link_unavailable()}
                                            </Text>
                                        )}
                                    </RowControls>
                                    <div className={styles.path}>
                                        <Text wrap="anywhere" select="text">
                                            {location.path}
                                        </Text>
                                    </div>
                                </div>
                            </GridListItem>
                        );
                    })}
                </GridList>
            }
        </Section>
    );
}
