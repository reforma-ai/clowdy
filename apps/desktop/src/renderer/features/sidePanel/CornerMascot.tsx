import { observer } from 'mobx-react-lite';
import { useEffect, useRef, useState } from 'react';

import { useRootStore } from '../../stores';
import styles from './CornerMascot.module.css';

export const CornerMascot = observer(function CornerMascot() {
    const root = useRootStore();
    const spaces = root.activity.spaces;
    const attention = spaces.some(space => space.attention);
    const working = spaces.some(space => space.working);
    const completions = [...root.activity.chats.values()]
        .filter(chat => chat.archivedAt === undefined)
        .map(chat => [chat.id, chat.completion?.id] as const);
    const completionKey = JSON.stringify(completions);
    const activeKey = JSON.stringify(
        [...root.activity.chats.values()]
            .filter(chat => chat.archivedAt === undefined)
            .map(chat => {
                const run = chat.orchestratorRunId && root.activity.runs.get(chat.orchestratorRunId);
                return [chat.id, run?.id, run?.status] as const;
            })
    );
    const previousActive = useRef<Map<string, string | undefined> | undefined>(undefined);
    const loaded = root.activity.loaded;
    const previous = useRef<Map<string, string | undefined> | undefined>(undefined);
    const timer = useRef<number | undefined>(undefined);
    const startTimer = useRef<number | undefined>(undefined);
    const svg = useRef<SVGSVGElement>(null);
    const [near, setNear] = useState(false);
    const [starting, setStarting] = useState(false);
    const [celebrating, setCelebrating] = useState(false);
    const face = useRef<SVGGElement>(null);
    const host = useRef<HTMLDivElement>(null);

    useEffect(() => {
        if (!loaded) return;
        const current = new Map(JSON.parse(completionKey) as [string, string | undefined][]);
        const finished =
            previous.current &&
            [...current].some(
                ([id, completion]) => completion && previous.current?.has(id) && previous.current.get(id) !== completion
            );
        previous.current = current;
        if (!finished) return;
        setCelebrating(true);
        window.clearTimeout(timer.current);
        timer.current = window.setTimeout(() => setCelebrating(false), 4000);
        if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
            svg.current?.animate?.(
                [
                    { transform: 'rotate(0deg)' },
                    { transform: 'rotate(-12deg)' },
                    { transform: 'rotate(10deg)' },
                    { transform: 'rotate(-4deg)' },
                    { transform: 'rotate(0deg)' },
                ],
                { duration: 500, easing: 'ease-in-out' }
            );
        }
    }, [completionKey, loaded]);

    useEffect(() => {
        if (!loaded) return;
        const current = new Map(
            (JSON.parse(activeKey) as [string, string | undefined, string | undefined][]).map(([chat, id, status]) => [
                chat,
                status === 'running' || status === 'queued' ? id : undefined,
            ])
        );
        const started =
            previousActive.current && [...current].some(([chat, id]) => id && previousActive.current?.get(chat) !== id);
        previousActive.current = current;
        if (!started) return;
        setStarting(true);
        window.clearTimeout(startTimer.current);
        startTimer.current = window.setTimeout(() => setStarting(false), 550);
        if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
        svg.current?.animate?.(
            [
                { transform: 'rotate(0)' },
                { transform: 'rotate(-8deg)' },
                { transform: 'rotate(8deg)' },
                { transform: 'rotate(0)' },
            ],
            { duration: 350, easing: 'ease-in-out' }
        );
    }, [activeKey, loaded]);

    useEffect(
        () => () => {
            window.clearTimeout(timer.current);
            window.clearTimeout(startTimer.current);
        },
        []
    );

    useEffect(() => {
        const move = (event: PointerEvent) => {
            const rect = host.current?.getBoundingClientRect();
            if (!rect || !face.current) return;
            const dx = event.clientX - (rect.left + rect.width / 2);
            const dy = event.clientY - (rect.top + rect.height / 2);
            const distance = Math.hypot(dx, dy);
            const overChrome = event.target instanceof Element && !!event.target.closest('[data-mascot-chrome]');
            setNear(overChrome);
            const scale = overChrome ? (Math.min(distance / 60, 1) * 2.5) / (distance || 1) : 0;
            face.current.style.transform = `translate(${dx * scale}px, ${dy * scale}px)`;
            if (svg.current) {
                const direction = Math.abs(dx) > Math.abs(dy) ? Math.sign(dx) : Math.sign(dy);
                const tilt = overChrome ? direction * Math.min(distance / 45, 16) : 0;
                svg.current.style.transform = `rotate(${tilt}deg)`;
            }
        };
        const reset = () => {
            if (face.current) face.current.style.transform = '';
            if (svg.current) svg.current.style.transform = '';
            setNear(false);
        };
        const leave = (event: PointerEvent) => {
            if (!event.relatedTarget) reset();
        };
        window.addEventListener('pointermove', move);
        window.addEventListener('pointerout', leave);
        window.addEventListener('blur', reset);
        return () => {
            window.removeEventListener('pointermove', move);
            window.removeEventListener('pointerout', leave);
            window.removeEventListener('blur', reset);
        };
    }, []);

    return (
        <div
            ref={host}
            className={styles.host}
            data-expression={
                celebrating
                    ? 'happy'
                    : starting
                      ? 'starting'
                      : near
                        ? 'curious'
                        : attention
                          ? 'waiting'
                          : working
                            ? 'working'
                            : 'sleeping'
            }
            aria-hidden="true"
        >
            <svg ref={svg} viewBox="0 0 100 100">
                {/* Cloud shape adapted from DiceBear Shape Face, CC0 1.0. */}
                <path
                    className={styles.cloud}
                    d="M50 17a11.2 11.2 0 0 1 19.4 6.3 11.2 11.2 0 0 1 11.98 16.5 11.2 11.2 0 0 1 0 20.4A11.2 11.2 0 0 1 69.4 76.7 11.2 11.2 0 0 1 50 83a11.2 11.2 0 0 1-19.4-6.3 11.2 11.2 0 0 1-11.98-16.5 11.2 11.2 0 0 1 0-20.4A11.2 11.2 0 0 1 30.6 23.3 11.2 11.2 0 0 1 50 17"
                />
                <g transform="translate(-4 4)">
                    <g ref={face} className={styles.face}>
                        <g className={styles.openEyes}>
                            <ellipse cx="40" cy="48" rx="3" ry="4" />
                            <ellipse cx="60" cy="48" rx="3" ry="4" />
                        </g>
                        <g
                            className={styles.closedEyes}
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="3"
                            strokeLinecap="round"
                        >
                            <path d="M36 47q4 6 8 0 M56 47q4 6 8 0" />
                        </g>
                        <g
                            className={styles.squint}
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="3"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                        >
                            <path d="M35 44l7 4-7 4 M65 44l-7 4 7 4 M47 60h6" />
                        </g>
                        <g
                            className={styles.brows}
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="2"
                            strokeLinecap="round"
                        >
                            <path d="M36 42l8 1 M56 43l8-1" />
                        </g>
                        <path
                            className={styles.workingSmile}
                            d="M46 59q4 4 8-1"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="3"
                            strokeLinecap="round"
                        />
                        <circle className={styles.smallMouth} cx="50" cy="59" r="2.5" />
                        <ellipse className={styles.openMouth} cx="50" cy="59" rx="3" ry="4" />
                        <path className={styles.happyMouth} d="M44 57h12a6 6 0 0 1-12 0" />
                    </g>
                </g>
            </svg>
        </div>
    );
});
