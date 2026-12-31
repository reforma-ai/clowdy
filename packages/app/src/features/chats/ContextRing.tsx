import { Button } from '@clowdy/components/Button';
import { Popover } from '@clowdy/components/Popover';
import { Show } from '@clowdy/components/Show';
import * as m from '@clowdy/i18n/messages';
import { useEffect, useRef, useState } from 'react';

import { useAgents } from '../../stores';
import styles from './ContextRing.module.css';
import { compactState } from './compactState';
import { type ContextFill, cacheReadout, contextFill, MIN_SUMMARIZE_TOKENS } from './contextUsage';
import { useCompact } from './useCompact';

import type { AgentInfo, Chat, Run } from '@clowdy/protocol';
import type { PointerEvent, ReactNode } from 'react';

export interface ContextRingProps {
    /** The chat the composer writes to. The new-chat page has none, and no context to show. */
    chat: Chat | undefined;
    /** The chat's orchestrator, which carries the latest reading of the context window (`run.context`). */
    run: Run | undefined;
}

/** The reading appears on hover, focus or a press. Only its explicit action requests compaction. */
export function ContextRing({ chat, run }: ContextRingProps) {
    const { agents } = useAgents();

    if (!chat || !run?.context || run.context.used < MIN_SUMMARIZE_TOKENS) return null;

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
    const popover = useRef<HTMLDivElement>(null);
    const panel = useRef<HTMLDivElement>(null);
    const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
    const [open, setOpen] = useState(false);
    /** A finger came down on the capsule while its reading was open, so this tap closes it. */
    const closes = useRef(false);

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
    // A finger leaves with every tap: the reading it opened stays until a tap elsewhere.
    const pointerLeave = (event: PointerEvent) => {
        if (event.pointerType !== 'touch') leave();
    };
    useEffect(() => () => clearTimeout(timer.current), []);
    // A popover that is not modal does not close by a press outside, and without the focus no blur closes it either.
    useEffect(() => {
        if (!open) return;
        const pressOutside = ({ target }: Event) => {
            if (!(target instanceof Node) || trigger.current?.contains(target) || popover.current?.contains(target))
                return;
            clearTimeout(timer.current);
            setOpen(false);
        };
        document.addEventListener('pointerdown', pressOutside, true);
        return () => document.removeEventListener('pointerdown', pressOutside, true);
    }, [open]);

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
                onPointerLeave={pointerLeave}
                onPointerDown={event => {
                    closes.current = event.pointerType === 'touch' && open;
                }}
                // Safari gives a pressed button no focus, so a press opens the reading by itself.
                onClick={() => {
                    if (closes.current) close();
                    else show();
                    closes.current = false;
                }}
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
                ref={popover}
                triggerRef={trigger}
                isOpen={open}
                isNonModal
                onOpenChange={value => {
                    if (!value) close();
                }}
                placement="top"
                offset={6}
                shouldCloseOnInteractOutside={element => !trigger.current?.contains(element)}
                spacing="md"
                className={styles.contextPopover}
            >
                <div
                    ref={panel}
                    role="dialog"
                    aria-label={m.desktop_conversation_context_usage()}
                    onPointerEnter={cancel}
                    onPointerLeave={pointerLeave}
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

/** The percent full as a compact horizontal capsule over a muted pill track. */
export function Ring({ fill }: { fill: ContextFill }) {
    return (
        <span className={styles.pill} data-tone={fill.tone} aria-hidden="true">
            <Show when={fill.percent > 0}>
                <span className={styles.pillFill} data-context-fill="" style={{ width: `${fill.percent}%` }} />
            </Show>
        </span>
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
