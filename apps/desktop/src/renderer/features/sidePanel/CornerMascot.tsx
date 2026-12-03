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
    const loaded = root.activity.loaded;
    const previous = useRef<Map<string, string | undefined> | undefined>(undefined);
    const timer = useRef<number | undefined>(undefined);
    const svg = useRef<SVGSVGElement>(null);
    const [near, setNear] = useState(false);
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
        timer.current = window.setTimeout(() => setCelebrating(false), 1800);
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

    useEffect(() => () => window.clearTimeout(timer.current), []);

    useEffect(() => {
        const move = (event: PointerEvent) => {
            const rect = host.current?.getBoundingClientRect();
            if (!rect || !face.current) return;
            const dx = event.clientX - (rect.left + rect.width / 2);
            const dy = event.clientY - (rect.top + rect.height / 2);
            const distance = Math.hypot(dx, dy);
            setNear(distance < 180);
            const scale = distance < 180 ? (Math.min(distance / 60, 1) * 2.5) / (distance || 1) : 0;
            face.current.style.transform = `translate(${dx * scale}px, ${dy * scale}px)`;
        };
        const reset = () => {
            if (face.current) face.current.style.transform = '';
            setNear(false);
        };
        window.addEventListener('pointermove', move);
        window.addEventListener('blur', reset);
        return () => {
            window.removeEventListener('pointermove', move);
            window.removeEventListener('blur', reset);
        };
    }, []);

    return (
        <div
            ref={host}
            className={styles.host}
            data-expression={
                near ? 'curious' : celebrating ? 'happy' : attention ? 'waiting' : working ? 'working' : 'sleeping'
            }
            aria-hidden="true"
        >
            <svg ref={svg} viewBox="0 0 100 100">
                {/* Cloud shape adapted from DiceBear Shape Face, CC0 1.0. */}
                <path
                    className={styles.cloud}
                    d="M50 17a11.2 11.2 0 0 1 19.4 6.3 11.2 11.2 0 0 1 11.98 16.5 11.2 11.2 0 0 1 0 20.4A11.2 11.2 0 0 1 69.4 76.7 11.2 11.2 0 0 1 50 83a11.2 11.2 0 0 1-19.4-6.3 11.2 11.2 0 0 1-11.98-16.5 11.2 11.2 0 0 1 0-20.4A11.2 11.2 0 0 1 30.6 23.3 11.2 11.2 0 0 1 50 17"
                />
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
                    <g className={styles.brows} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                        <path d="M36 42l8 1 M56 43l8-1" />
                    </g>
                    <circle className={styles.smallMouth} cx="50" cy="59" r="2.5" />
                    <ellipse className={styles.openMouth} cx="50" cy="59" rx="3" ry="4" />
                    <path className={styles.happyMouth} d="M44 57h12a6 6 0 0 1-12 0" />
                </g>
            </svg>
        </div>
    );
});
