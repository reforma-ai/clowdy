import { Button } from '@clowdy/components/Button';
import { Chip } from '@clowdy/components/Chip';
import { GridList, GridListItem } from '@clowdy/components/List';
import { Spinner } from '@clowdy/components/Spinner';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { Box, CodeBraces, Commit, Page, Terminal, Tool } from '@clowdy/icons/14';
import { type ComponentType, type ReactNode, type SVGProps, useEffect, useState } from 'react';

import { RunStatusPill, StatusDot } from '../../shared';
import { AgentAvatar } from '../../stream';
import { ChatIcon } from '../agents/ChatIcon';
import styles from './DetailSections.module.css';
import { type Activity, formatAgo, type ResultRow, resultRows } from './taskView';
import { useTaskArtifacts } from './useTaskArtifacts';

import type { Artifact, TaskId } from '@clowdy/protocol';
import type { TaskChatRow } from './taskChats';

export interface SectionProps {
    title: string;
    /** Shown after the title when it is above zero. */
    count?: number;
    /** What else the header says, after the title and the count: a roll-up chip. */
    aside?: ReactNode;
    children: ReactNode;
}

export function Section({ title, count, aside, children }: SectionProps) {
    return (
        <section className={styles.section}>
            <div className={styles.head}>
                <Text variant="heading-6">{title}</Text>
                {count !== undefined && count > 0 && <span className={styles.badge}>{count}</span>}
                {aside}
            </div>
            {children}
        </section>
    );
}

/** The line a section says when it has nothing to list. */
export const None = ({ children }: { children: ReactNode }) => (
    <Text variant="sm" color="secondary">
        {children}
    </Text>
);

/** What a section says when its read failed, with a button that reads it again. `alert` for a failure that comes after the section showed its contents. */
export function InlineRetry({ message, onRetry, role }: { message: string; onRetry: () => void; role?: 'alert' }) {
    return (
        <div className={styles.failed} role={role}>
            <None>{message}</None>
            <Button size="xs" variant="bordered" onPress={onRetry}>
                {m.common_retry()}
            </Button>
        </div>
    );
}

/**
 * The chats that made the task or work on it, a thread below the chat it came from. A chat whose agent works on the task (or did) carries that agent's status;
 * a chat that only made the task says so. A press opens the chat.
 */
export function TaskChats({ rows, onOpen }: { rows: readonly TaskChatRow[]; onOpen: (chatId: string) => void }) {
    if (rows.length === 0) return null;

    return (
        <Section title={m.desktop_workspace_chats()} count={rows.length}>
            <GridList aria-label={m.desktop_workspace_task_chats()} className={styles.rows}>
                {rows.map(({ chat, run, depth }) => (
                    <GridListItem
                        key={chat.id}
                        id={chat.id}
                        text={chat.title}
                        icon={<ChatIcon chat={chat} run={run} showStatus={false} />}
                        style={{ paddingInlineStart: `calc(var(--spacing-md) + ${depth} * var(--spacing-lg))` }}
                        onAction={() => onOpen(chat.id)}
                        endAffix={
                            run ? (
                                <RunStatusPill run={run} />
                            ) : (
                                <Chip
                                    tone="neutral"
                                    shape="pill"
                                    icon={<StatusDot tone="neutral" />}
                                    title={m.desktop_workspace_created_this_task()}
                                >
                                    {m.desktop_task_created()}
                                </Chip>
                            )
                        }
                    />
                ))}
            </GridList>
        </Section>
    );
}

const RESULT_ICONS: Record<Artifact['kind'], ComponentType<SVGProps<SVGSVGElement>>> = {
    diff: CodeBraces,
    commit: Commit,
    check: Terminal,
    doc: Page,
    build: Tool,
};

function ResultContent({ row }: { row: ResultRow }) {
    const Icon = RESULT_ICONS[row.kind];

    return (
        <>
            <span aria-hidden className={styles.icon}>
                <Icon />
            </span>
            <span className={styles.rowText}>
                <span className={styles.rowTitle}>{row.title}</span>
            </span>
            {row.meta && <span className={styles.meta}>{row.meta}</span>}
            {row.verdict && (
                <Chip shape="pill" tone={row.verdict.tone}>
                    {row.verdict.label}
                </Chip>
            )}
        </>
    );
}

/** What the task produced: changes, commits, checks, documents. A document opens on the Docs tab. */
export function Results({
    taskId,
    expectChecks,
    onOpenDoc,
}: {
    taskId: TaskId;
    expectChecks: boolean;
    onOpenDoc: (path: string) => void;
}) {
    const { state, retry } = useTaskArtifacts(taskId);
    const rows = state.status === 'ready' ? resultRows(state.artifacts, { expectChecks }) : [];

    if (state.status === 'ready' && rows.length === 0 && !expectChecks) return null;

    return (
        <Section title={m.desktop_workspace_results()} count={rows.length}>
            {state.status === 'loading' && <Spinner size="sm" aria-label={m.desktop_workspace_loading_results()} />}
            {state.status === 'failed' && <InlineRetry message={m.desktop_task_results_failed()} onRetry={retry} />}
            {state.status === 'ready' && rows.length === 0 && (
                <None>{m.desktop_workspace_nothing_yet_changes_and_checks_show_up_here()}</None>
            )}
            {rows.length > 0 && (
                <GridList aria-label={m.desktop_workspace_task_results()} className={styles.rows}>
                    {rows.map(row => (
                        <GridListItem
                            key={row.id}
                            id={row.id}
                            textValue={row.title}
                            onAction={row.docPath ? () => onOpenDoc(row.docPath as string) : undefined}
                        >
                            <span className={styles.rowContent}>
                                <ResultContent row={row} />
                            </span>
                        </GridListItem>
                    ))}
                </GridList>
            )}
        </Section>
    );
}

/** A minute-resolution clock for "2 minutes ago". */
function useNow(): number {
    const [now, setNow] = useState(Date.now);

    useEffect(() => {
        const timer = setInterval(() => setNow(Date.now()), 30_000);

        return () => clearInterval(timer);
    }, []);

    return now;
}

/** The newest things that happened to the task. */
export function LatestActivity({ activity }: { activity: readonly Activity[] }) {
    const now = useNow();

    if (activity.length === 0) return null;

    return (
        <Section title={m.desktop_workspace_activity()}>
            <div className={styles.events}>
                {activity.map(event => (
                    <div
                        key={event.id}
                        className={styles.activity}
                        title={event.detail ? `${event.text}\n${event.detail}` : undefined}
                    >
                        {event.run ? (
                            <AgentAvatar role={event.run.role} className={styles.eventIcon} />
                        ) : (
                            <span aria-hidden className={styles.eventIcon}>
                                <Box />
                            </span>
                        )}
                        <span className={styles.event}>
                            {event.text}
                            {event.detail && <span className={styles.eventDetail}> {event.detail}</span>}
                        </span>
                        <span className={styles.eventTime}>{formatAgo(event.at, now)}</span>
                    </div>
                ))}
            </div>
        </Section>
    );
}
