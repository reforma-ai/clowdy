import { Button } from '@clowdy/components/Button';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { ChevronDown } from '@clowdy/icons/8';
import { Check, Close, Globe, Mcp, Page, Terminal, Tool } from '@clowdy/icons/14';
import { Fragment, useState } from 'react';

import styles from './ApprovalCard.module.css';
import { StreamPlate } from './StreamCard';

import type { ApprovalDecision, ApprovalSubject, StreamItemBody } from '@clowdy/protocol';
import type { ComponentType, SVGProps } from 'react';

type ApprovalBody = Extract<StreamItemBody, { kind: 'approval' }>;

export interface ApprovalCardProps {
    approval: ApprovalBody;
    /** Called with the person's decision. Without it the card is read-only; so is one whose `state` is not `open`, whatever the run is doing. */
    onDecide?: (decision: ApprovalDecision) => void | Promise<void>;
}

/** A command longer than this is cut, with a line that opens the rest. */
const CLIP_LINES = 4;

/** Deny stands at the left of the row, the lasting answer beside the main one, which is the button that says yes once. */
const BUTTONS: readonly {
    decision: ApprovalDecision;
    label: (approval: ApprovalBody) => string;
    variant: 'ghost' | 'bordered' | 'filled';
    color: 'secondary' | 'danger' | 'contrast';
}[] = [
    {
        decision: 'reject',
        label: () => m.desktop_conversation_deny(),
        variant: 'ghost',
        color: 'danger',
    },
    {
        decision: 'allow_always',
        label: ({ subject }) =>
            subject.kind === 'site'
                ? m.desktop_conversation_allow_for_this_chat()
                : m.desktop_conversation_allow_for_session(),
        variant: 'bordered',
        color: 'secondary',
    },
    {
        decision: 'allow_once',
        label: ({ decisions }) =>
            decisions.includes('allow_always') ? m.desktop_conversation_allow_once() : m.desktop_conversation_allow(),
        variant: 'filled',
        color: 'contrast',
    },
];

const OUTCOMES: Record<ApprovalDecision, string> = {
    get allow_once() {
        return m.desktop_conversation_allowed_once();
    },
    get allow_always() {
        return m.desktop_conversation_allowed_for_the_session();
    },
    get reject() {
        return m.desktop_conversation_denied();
    },
};

const SUBJECT_ICONS: Record<ApprovalSubject['kind'], ComponentType<SVGProps<SVGSVGElement>>> = {
    command: Terminal,
    file_change: Page,
    site: Globe,
    tool_use: Tool,
};

function iconOf({ subject, toolCallId }: ApprovalBody) {
    if (subject.kind === 'tool_use') {
        // Older daemons put registration requests directly in the stream with these names and a server summary.
        const legacyMcpRegistration =
            !toolCallId &&
            (subject.tool === 'Add MCP server' || subject.tool === 'Replace MCP server') &&
            subject.detail?.startsWith('Server: ');

        if (subject.icon === 'mcp' || legacyMcpRegistration) return Mcp;
    }

    return SUBJECT_ICONS[subject.kind];
}

/** What is asked, in one phrase. */
function headingOf(subject: ApprovalSubject): string {
    switch (subject.kind) {
        case 'command':
            return m.desktop_conversation_run_this_command();
        case 'file_change':
            return subject.paths.length === 1
                ? m.desktop_conversation_change_this_file()
                : m.desktop_conversation_change_these_files();
        case 'site':
            return m.desktop_conversation_use_this_site();
        case 'tool_use':
            return m.desktop_conversation_use_tool({ tool: subject.tool });
    }
}

/** The command as a shell shows it: `$` and the text, cut at four lines until the person asks for the rest. */
function CommandBlock({ command, cwd }: { command: string; cwd?: string }) {
    const [showsAll, setShowsAll] = useState(false);
    const lines = command.split('\n');
    const hidden = Math.max(0, lines.length - CLIP_LINES);
    const visible = showsAll || hidden === 0 ? command : lines.slice(0, CLIP_LINES).join('\n');

    return (
        <div className={styles.block}>
            <pre className={styles.code}>{`$ ${visible}`}</pre>

            {hidden > 0 && (
                // In the text's own color, not the muted one: on the block's tint the muted words fall below the 4.5:1 a small control needs.
                <Button
                    type="button"
                    variant="inline"
                    size="sm"
                    className={styles.more}
                    aria-expanded={showsAll}
                    onPress={() => setShowsAll(value => !value)}
                >
                    {showsAll
                        ? m.desktop_conversation_show_less()
                        : hidden === 1
                          ? 'Show 1 more line'
                          : `Show ${hidden} more lines`}
                    <ChevronDown className="chevron" aria-expanded={showsAll} aria-hidden />
                </Button>
            )}

            {cwd && (
                <Text variant="xs" color="secondary" className={styles.cwd}>
                    {cwd}
                </Text>
            )}
        </div>
    );
}

/** A path may break after any of its slashes, so a deep one wraps instead of pushing the card wider. */
function PathLine({ path }: { path: string }) {
    return (
        <li className={styles.path}>
            {path.split(/(\/)/).map((part, index) => (
                <Fragment key={index}>
                    {part}
                    {part === '/' && <wbr />}
                </Fragment>
            ))}
        </li>
    );
}

function Subject({ subject, title }: { subject: ApprovalSubject; title: string }) {
    switch (subject.kind) {
        case 'command':
            return <CommandBlock command={subject.command} cwd={subject.cwd} />;
        case 'file_change':
            return (
                <ul className={styles.paths} aria-label={m.desktop_files()}>
                    {subject.paths.map(path => (
                        <PathLine key={path} path={path} />
                    ))}
                </ul>
            );
        case 'site':
            return (
                <Text variant="sm" color="secondary" className={styles.detail}>
                    {subject.origin}
                </Text>
            );
        case 'tool_use': {
            // What the agent calls the request says more than the tool's name when it differs from it.
            const detail = subject.detail ?? (title !== subject.tool ? title : undefined);

            return detail ? (
                <Text variant="sm" color="secondary" className={styles.detail}>
                    {detail}
                </Text>
            ) : null;
        }
    }
}

/** What became of a request that is not open, at the right end of its heading. */
function Outcome({ approval }: { approval: ApprovalBody }) {
    const { state, decision } = approval;

    if (state === 'decided' && decision) {
        const allowed = decision !== 'reject';

        return (
            <div className={styles.outcome} data-tone={allowed ? 'allowed' : 'denied'}>
                {allowed ? <Check aria-hidden /> : <Close aria-hidden />}
                <Text color={allowed ? undefined : 'secondary'}>
                    {approval.subject.kind === 'site' && decision === 'allow_always'
                        ? m.desktop_conversation_allowed_for_this_chat()
                        : OUTCOMES[decision]}
                </Text>
            </div>
        );
    }

    return (
        <div className={styles.outcome}>
            <Text color="secondary">
                {state === 'expired' ? m.desktop_conversation_expired() : m.desktop_conversation_cancelled()}
            </Text>
        </div>
    );
}

/**
 * A request of the agent for permission to do something, in the stream after the call it is about: what it wants (a command, files, a tool) and the
 * answers the agent's options allow, as Deny, Allow for session and Allow once. The buttons belong to the item's own `state`, not to the run's: a request
 * that waits keeps them, whatever the run is doing, and an answered, withdrawn or expired one keeps what was asked and says what became of it.
 */
export function ApprovalCard({ approval, onDecide }: ApprovalCardProps) {
    const { subject, title, decisions, state } = approval;
    const [pending, setPending] = useState<ApprovalDecision | null>(null);
    const Icon = iconOf(approval);
    const isOpen = state === 'open';

    const decide = async (decision: ApprovalDecision) => {
        if (!onDecide || pending) return;

        setPending(decision);

        try {
            // A refusal is shown by the caller, and the card stays open for another try.
            await onDecide(decision);
        } catch {
            toast.error({ message: m.desktop_conversation_could_not_submit_the_decision() });
        } finally {
            setPending(null);
        }
    };

    return (
        // A group, not a `section`: a labelled section is a landmark, and a chat holds many cards.
        <StreamPlate role="group" size="lg" settled={!isOpen} aria-label={headingOf(subject)}>
            <div className={styles.heading}>
                <Icon className={styles.headingIcon} aria-hidden />
                <Text weight="medium">{headingOf(subject)}</Text>
                {!isOpen && <Outcome approval={approval} />}
            </div>

            <Subject subject={subject} title={title} />

            {isOpen && !onDecide && <Text color="secondary">{m.desktop_conversation_waiting_for_an_answer()}</Text>}

            {isOpen && onDecide && (
                <div className={styles.actions}>
                    {BUTTONS.filter(({ decision }) => decisions.includes(decision)).map(
                        ({ decision, label, variant, color }) => (
                            <Button
                                key={decision}
                                type="button"
                                size="sm"
                                variant={variant}
                                color={color}
                                className={decision === 'reject' ? styles.deny : undefined}
                                isPending={pending === decision}
                                isDisabled={pending !== null && pending !== decision}
                                onPress={() => void decide(decision)}
                            >
                                {label(approval)}
                            </Button>
                        )
                    )}
                </div>
            )}
        </StreamPlate>
    );
}
