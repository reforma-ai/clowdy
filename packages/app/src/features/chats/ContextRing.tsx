import { Button } from '@clowdy/components/Button';
import { Popover } from '@clowdy/components/Popover';
import { Show } from '@clowdy/components/Show';
import * as m from '@clowdy/i18n/messages';
import { useEffect, useRef, useState } from 'react';

import { useAgents } from '../../stores';
import styles from './ContextRing.module.css';
import { compactState } from './compactState';
import { type ContextFill, cacheReadout, contextFill } from './contextUsage';
import { useCompact } from './useCompact';

import type { AgentInfo, Chat, Run } from '@clowdy/protocol';
import type { ReactNode } from 'react';

export interface ContextRingProps {
    /** The chat the composer writes to. The new-chat page has none, and no context to show. */
    chat: Chat | undefined;
    /** The chat's orchestrator, which carries the latest reading of the context window (`run.context`). */
    run: Run | undefined;
}

/** The reading appears on hover or focus. Only its explicit action requests compaction. */
export function ContextRing({ chat, run }: ContextRingProps) {
    const { agents } = useAgents();

    if (!chat || !run?.context) return null;

    return <ContextRingReadout key={chat.id} chat={chat} run={run} fill={contextFill(run.context)} agents={agents} />;
}

function ContextRingReadout({
    chat,
    run,
    fill,
    agents,
}: {
    chat: Chat;
    run: Run;
    fill: ContextFill;
    agents: readonly AgentInfo[];
}) {
    const cache = cacheReadout(run.usage);
    const { available, queued, disabledReason } = compactState(chat, run, agents);
    const { compact, isPending } = useCompact(chat.id);
    const trigger = useRef<HTMLButtonElement>(null);
    const panel = useRef<HTMLDivElement>(null);
    const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
    const [open, setOpen] = useState(false);

    const cancel = () => clearTimeout(timer.current);
    const close = () => {
        cancel();
        setOpen(false);
    };
    const show = () => {
        cancel();
        setOpen(true);
    };
    const leave = () => {
        cancel();
        timer.current = setTimeout(() => {
            if (!panel.current?.contains(document.activeElement)) close();
        }, 250);
    };
    useEffect(() => () => clearTimeout(timer.current), []);

    return (
        <>
            <button
                type="button"
                ref={trigger}
                className={styles.readOnly}
                data-context-ring=""
                aria-label={m.desktop_context_usage_usage({ usage: fill.label })}
                aria-expanded={open}
                aria-haspopup="dialog"
                onPointerEnter={event => {
                    if (event.pointerType === 'touch') return;
                    cancel();
                    timer.current = setTimeout(show, 500);
                }}
                onPointerLeave={leave}
                onFocus={show}
                onBlur={event => {
                    if (!panel.current?.contains(event.relatedTarget)) leave();
                }}
                onKeyDown={event => {
                    if (event.key === 'Escape') close();
                    if (event.key === 'Tab' && !event.shiftKey && open) {
                        const action = panel.current?.querySelector<HTMLElement>(
                            'button:not(:disabled), [role="button"][aria-disabled="true"][tabindex="0"]'
                        );
                        if (action) {
                            event.preventDefault();
                            action.focus();
                        }
                    }
                }}
            >
                <Ring fill={fill} />
            </button>
            <Popover
                triggerRef={trigger}
                isOpen={open}
                isNonModal
                onOpenChange={value => {
                    if (!value) close();
                }}
                placement="bottom"
                offset={4}
                shouldCloseOnInteractOutside={element => !trigger.current?.contains(element)}
                spacing="md"
                className={styles.contextPopover}
            >
                <div
                    ref={panel}
                    role="dialog"
                    aria-label={m.desktop_conversation_context_usage()}
                    onPointerEnter={cancel}
                    onPointerLeave={leave}
                    onFocus={cancel}
                    onBlur={event => {
                        if (
                            !event.currentTarget.contains(event.relatedTarget) &&
                            event.relatedTarget !== trigger.current
                        )
                            leave();
                    }}
                    onKeyDown={event => {
                        if (event.key === 'Escape') {
                            trigger.current?.focus();
                            close();
                        }
                    }}
                >
                    <ContextReadout fill={fill}>
                        {cache && (
                            <div className={styles.readout}>
                                <span>{m.desktop_conversation_cache_hit_rate()}</span>
                                <span>{cache.label}</span>
                            </div>
                        )}
                        {available && (
                            <Button
                                variant="ghost"
                                size="xs"
                                fullWidth
                                className={styles.summarize}
                                isDisabled={queued}
                                disabledReason={disabledReason}
                                tooltipPlacement="bottom"
                                isPending={isPending}
                                onPress={() => void compact()}
                            >
                                {m.desktop_conversation_summarize()}
                            </Button>
                        )}
                    </ContextReadout>
                </div>
            </Popover>
        </>
    );
}

/** The ring's side in px: it sits in a button of the model picker's size, so it can be a little larger than a glyph. */
const RING_SIZE = 14;

/** The percent full as an arc from the top, clockwise, over a track. The path is 100 long, so the dash is the percent. */
export function Ring({ fill }: { fill: ContextFill }) {
    return (
        <svg
            className={styles.ring}
            data-tone={fill.tone}
            viewBox="0 0 18 18"
            width={RING_SIZE}
            height={RING_SIZE}
            aria-hidden="true"
        >
            <circle className={styles.track} cx="9" cy="9" r="8" />
            <Show when={fill.percent > 0}>
                <circle
                    className={styles.arc}
                    cx="9"
                    cy="9"
                    r="8"
                    pathLength={100}
                    strokeDasharray={`${fill.percent} ${100 - fill.percent}`}
                    transform="rotate(-90 9 9)"
                />
            </Show>
        </svg>
    );
}

function ContextReadout({ fill, children }: { fill: ContextFill; children?: ReactNode }) {
    return (
        <div className={styles.figures}>
            <div className={styles.readout}>
                <span>{fill.label}</span>
                <span>{`${fill.used} / ${fill.size}`}</span>
            </div>
            <div
                className={styles.bar}
                data-tone={fill.tone}
                role="meter"
                aria-label={m.desktop_conversation_context_used()}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={fill.percent}
                aria-valuetext={fill.label}
            >
                <div className={styles.fill} style={{ width: `${fill.percent}%` }} />
            </div>
            {children}
        </div>
    );
}
