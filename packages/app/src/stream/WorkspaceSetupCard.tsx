import { Button } from '@clowdy/components/Button';
import { Collapsible, CollapsibleMotionContent, CollapsibleTrigger } from '@clowdy/components/Collapsible';
import { Shimmer } from '@clowdy/components/Shimmer';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { ChevronDown } from '@clowdy/icons/8';
import { AttentionCircle, Circle, CircleCheck, CircleMinus, WorktreeFolder } from '@clowdy/icons/14';
import { cn } from '@clowdy/lib';
import { STOPPED_TOOL } from '@clowdy/protocol';
import { useState } from 'react';

import { i18nDaemon } from '../shared/i18nDaemon';
import { formatDuration } from '../shared/time';
import { titleWhenCut } from '../shared/titleWhenCut';
import { useNow } from '../shared/useNow';
import { WorkingIndicator } from '../shared/WorkingIndicator';
import { firstString } from './toolView';
import styles from './WorkspaceSetupCard.module.css';

import type { StreamItemBody, WorkspaceSetupProgress, WorkspaceSetupStep } from '@clowdy/protocol';
import type { ReactNode } from 'react';

type ToolBody = Extract<StreamItemBody, { kind: 'tool' }>;
/** The step that makes the chat's worktree, from a device that says how each part of it goes. */
export type WorkspaceSetupCall = ToolBody & { setup: WorkspaceSetupProgress };
type StepState = WorkspaceSetupStep['state'];

/** The branch of the base as a person calls it: `main` for `origin/main`. */
const baseName = (input: unknown) => (firstString(input, ['base']) ?? '').replace(/^origin\//, '');

/** What the row of a step says. A command is its own words, and a failed step is named only: the reason under it says that it failed. */
function stepLabel({ kind }: WorkspaceSetupStep, state: StepState, branch: string): string {
    switch (kind) {
        case 'fetch':
            return {
                pending: m.desktop_worktree_step_fetch_pending,
                running: m.desktop_worktree_step_fetch_running,
                done: m.desktop_worktree_step_fetch_done,
                error: m.desktop_worktree_step_fetch_pending,
                skipped: m.desktop_worktree_step_fetch_skipped,
            }[state]({ branch });
        case 'files':
            return {
                pending: m.desktop_worktree_step_files_pending,
                running: m.desktop_worktree_step_files_running,
                done: m.desktop_worktree_step_files_done,
                error: m.desktop_worktree_step_files_pending,
                skipped: m.desktop_worktree_step_files_pending,
            }[state]();
        default:
            return {
                pending: m.desktop_worktree_step_worktree_pending,
                running: m.desktop_worktree_step_worktree_running,
                done: m.desktop_worktree_step_worktree_done,
                error: m.desktop_worktree_step_worktree_pending,
                skipped: m.desktop_worktree_step_worktree_pending,
            }[state]();
    }
}

const STATE_NAMES: Record<StepState, () => string> = {
    pending: m.desktop_conversation_pending,
    running: m.desktop_conversation_in_progress,
    done: m.desktop_conversation_done,
    error: m.desktop_status_failed,
    skipped: m.desktop_ci_skipped,
};

const STATE_ICONS = { pending: Circle, done: CircleCheck, error: AttentionCircle, skipped: CircleMinus };

/** How long a step took. Most of git's take less than a second, which is not `0s`. */
const took = (milliseconds: number) =>
    milliseconds < 1000 ? `<${formatDuration(1000)}` : formatDuration(milliseconds);

function Running({ since }: { since: number }) {
    return <>{formatDuration(useNow(1000) - since)}</>;
}

function StepRow({ step, state, branch }: { step: WorkspaceSetupStep; state: StepState; branch: string }) {
    const { command, startedAt, endedAt, error } = step;
    const Icon = state === 'running' ? undefined : STATE_ICONS[state];

    return (
        <li className={styles.step} data-state={state}>
            <span className={styles.stepIcon} role="img" aria-label={STATE_NAMES[state]()}>
                {Icon ? <Icon aria-hidden /> : <WorkingIndicator size={14} aria-hidden />}
            </span>
            <div className={styles.stepText}>
                {command === undefined ? (
                    <Text>{stepLabel(step, state, branch)}</Text>
                ) : (
                    <code className={styles.command}>{command}</code>
                )}
                {error && error !== STOPPED_TOOL && (
                    <Text variant="sm" className={styles.reason}>
                        {i18nDaemon(error)}
                    </Text>
                )}
            </div>
            <Text variant="sm" color="secondary" className={styles.time}>
                {state === 'skipped' && command !== undefined ? (
                    m.desktop_ci_skipped()
                ) : startedAt === undefined ? null : endedAt !== undefined ? (
                    took(endedAt - startedAt)
                ) : state === 'running' ? (
                    <Running since={startedAt} />
                ) : null}
            </Text>
        </li>
    );
}

function Steps({ call, active }: { call: WorkspaceSetupCall; active: boolean }) {
    const branch = baseName(call.input);

    return (
        <ul className={styles.steps}>
            {call.setup.steps.map(step => (
                // A step of a turn that is over does not run any more, whatever the device last wrote of it.
                <StepRow
                    key={step.id}
                    step={step}
                    state={step.state === 'running' && !active ? 'skipped' : step.state}
                    branch={branch}
                />
            ))}
        </ul>
    );
}

/** From the start of the first step to the end of the last, or nothing when the device timed none. */
function totalOf(steps: readonly WorkspaceSetupStep[]): number | undefined {
    const starts = steps.flatMap(({ startedAt }) => startedAt ?? []);
    const ends = steps.flatMap(({ endedAt }) => endedAt ?? []);

    return starts.length > 0 && ends.length > 0 ? Math.max(...ends) - Math.min(...starts) : undefined;
}

function LogToggle({ showsLog, onToggle }: { showsLog: boolean; onToggle: () => void }) {
    return (
        <Button variant="inline" size="sm" className={styles.logToggle} aria-expanded={showsLog} onPress={onToggle}>
            {showsLog ? m.desktop_worktree_step_hide_log() : m.desktop_worktree_step_show_log()}
            <ChevronDown className="chevron" aria-expanded={showsLog} aria-hidden />
        </Button>
    );
}

function SetupDetails({
    call,
    running,
    loose,
    actions,
    log,
    showsLog: controlledShowsLog,
}: {
    call: WorkspaceSetupCall;
    running: boolean;
    loose?: string;
    actions?: ReactNode;
    log: string;
    showsLog?: boolean;
}) {
    const [localShowsLog, setLocalShowsLog] = useState(false);
    const hasHeaderToggle = controlledShowsLog !== undefined;
    const showsLog = hasHeaderToggle ? controlledShowsLog : localShowsLog;
    const showFooterLog = !hasHeaderToggle && Boolean(log);

    return (
        <>
            <div className={styles.body}>
                <Steps call={call} active={running} />
                {loose && (
                    <Text variant="sm" className={cn(styles.reason, styles.loose)}>
                        {i18nDaemon(loose, call.errorMessage)}
                    </Text>
                )}
            </div>
            {(actions || showFooterLog) && (
                <div className={styles.foot}>
                    {actions}
                    {showFooterLog && <LogToggle showsLog={showsLog} onToggle={() => setLocalShowsLog(v => !v)} />}
                </div>
            )}
            {log && showsLog && <pre className={styles.log}>{log}</pre>}
        </>
    );
}

/** The worktree is ready: the same card as while it ran, folded to its header until opened, with the log behind its own toggle. */
function ReadyCard({ call, branch, log }: { call: WorkspaceSetupCall; branch?: string; log: string }) {
    const [open, setOpen] = useState(false);
    const { steps } = call.setup;
    const total = totalOf(steps);
    const unfinished = steps.some(({ kind, state }) => kind === 'command' && state === 'skipped');
    const title = unfinished ? m.desktop_worktree_step_unfinished() : m.desktop_worktree_step_prepared();

    return (
        <Collapsible
            className={cn(styles.card, styles.collapsible)}
            data-state="done"
            open={open}
            onOpenChange={setOpen}
            role="group"
            aria-label={title}
        >
            <CollapsibleTrigger as="button" className={cn(styles.head, styles.headTrigger)}>
                <WorktreeFolder className={styles.headIcon} aria-hidden />
                <Text weight="medium" className={styles.title}>
                    {title}
                </Text>
                {branch && (
                    <code className={styles.branch} onPointerEnter={titleWhenCut(branch)}>
                        {branch}
                    </code>
                )}
                <span className={styles.headMeta}>
                    {total !== undefined && (
                        <Text variant="sm" color="secondary" className={styles.time}>
                            {took(total)}
                        </Text>
                    )}
                    <ChevronDown className={cn('chevron', styles.chevron)} aria-expanded={open} aria-hidden />
                </span>
            </CollapsibleTrigger>
            <CollapsibleMotionContent>
                <div className={styles.panel}>
                    <SetupDetails call={call} running={false} log={log} />
                </div>
            </CollapsibleMotionContent>
        </Collapsible>
    );
}

export interface WorkspaceSetupCardProps {
    call: WorkspaceSetupCall;
    /** The stream's run is going: a step that still runs is live, not left unfinished. */
    active: boolean;
    /** What fixes a failure, as buttons in the order they stand (`WorkspaceSetupActions`). */
    actions?: ReactNode;
}

/**
 * How the chat's worktree is prepared: a card with a row for each step while it goes and when it failed, with the reason under the step that did, what to do about
 * it and the whole log. Once the worktree is ready it keeps the same card, folded to its header until opened, with the log behind its toggle.
 */
export function WorkspaceSetupCard({ call, active, actions }: WorkspaceSetupCardProps) {
    const [showsLog, setShowsLog] = useState(false);
    const branch = firstString(call.input, ['branch']);
    const log = typeof call.output === 'string' ? call.output : '';

    if (call.state === 'done') return <ReadyCard call={call} branch={branch} log={log} />;

    const running = call.state === 'running' && active;
    const stopped = !running && (call.state === 'running' || call.error === STOPPED_TOOL);
    const title = running
        ? m.desktop_worktree_step_preparing()
        : stopped
          ? m.desktop_worktree_step_stopped()
          : m.desktop_worktree_step_failed();
    // A failure between two steps (a config that cannot be read, a folder that is gone) belongs to no row.
    const loose = !running && !stopped && !call.setup.steps.some(({ state }) => state === 'error') ? call.error : '';

    return (
        // A group, not a `section`: a labelled section is a landmark, and a chat holds many cards.
        <div className={styles.card} role="group" aria-label={title}>
            <div className={styles.head}>
                <WorktreeFolder className={styles.headIcon} aria-hidden />
                {running ? (
                    <Shimmer as="span" className={styles.title} duration={1}>
                        {title}
                    </Shimmer>
                ) : (
                    <Text weight="medium" className={styles.title}>
                        {title}
                    </Text>
                )}
                {branch && (
                    <code className={styles.branch} onPointerEnter={titleWhenCut(branch)}>
                        {branch}
                    </code>
                )}
                {log && <LogToggle showsLog={showsLog} onToggle={() => setShowsLog(value => !value)} />}
            </div>
            <SetupDetails call={call} running={running} loose={loose} actions={actions} log={log} showsLog={showsLog} />
        </div>
    );
}
