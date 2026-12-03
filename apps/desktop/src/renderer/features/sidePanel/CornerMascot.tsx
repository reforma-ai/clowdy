import { observer } from 'mobx-react-lite';
import { useEffect, useRef, useState } from 'react';

import { useRootStore } from '../../stores';
import styles from './CornerMascot.module.css';
import { colors, shapes, useMascotAppearance } from './mascotAppearance';

const codingSymbols = ['<', '!', '/', '~', '$', '&', '*', '#', '(', ')', '>'];
const randomSymbol = () => codingSymbols[Math.floor(Math.random() * codingSymbols.length)];

export const CornerMascot = observer(function CornerMascot() {
    const appearance = useMascotAppearance();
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
                const run = chat.orchestratorRunId ? root.activity.runs.get(chat.orchestratorRunId) : undefined;
                return [chat.id, run?.id, run?.status] as const;
            })
    );
    const previousActive = useRef<Map<string, string | undefined> | undefined>(undefined);
    const loaded = root.activity.loaded;
    const previous = useRef<Map<string, string | undefined> | undefined>(undefined);
    const timer = useRef<number | undefined>(undefined);
    const startTimer = useRef<number | undefined>(undefined);
    const pokeTimer = useRef<number | undefined>(undefined);
    const svg = useRef<SVGSVGElement>(null);
    const pokeMotion = useRef<HTMLDivElement>(null);
    const [symbols, setSymbols] = useState(() => Array.from({ length: 3 }, randomSymbol));
    const [near, setNear] = useState(false);
    const [watchingComposer, setWatchingComposer] = useState(false);
    const [highLoad, setHighLoad] = useState(false);
    const [starting, setStarting] = useState(false);
    const [celebrating, setCelebrating] = useState(false);
    const [poked, setPoked] = useState(false);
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

    useEffect(() => {
        const onMessageSent = () => {
            setStarting(true);
            window.clearTimeout(startTimer.current);
            startTimer.current = window.setTimeout(() => setStarting(false), 3000);
        };
        window.addEventListener('clowdy:message-sent', onMessageSent);
        return () => window.removeEventListener('clowdy:message-sent', onMessageSent);
    }, []);

    useEffect(
        () => () => {
            window.clearTimeout(timer.current);
            window.clearTimeout(startTimer.current);
            window.clearTimeout(pokeTimer.current);
        },
        []
    );

    useEffect(() => {
        let stopped = false;
        let average: number | undefined;
        let high = false;
        let samples = 0;
        let request = 0;
        let controller: AbortController | undefined;
        const poll = async () => {
            controller?.abort();
            controller = new AbortController();
            const active = controller;
            const current = ++request;
            let timeout: number | undefined;
            try {
                const health = await Promise.race([
                    root.transport.getHealth(active.signal),
                    new Promise<never>((_, reject) => {
                        timeout = window.setTimeout(() => {
                            active.abort();
                            reject(new Error('Health timeout'));
                        }, 4000);
                    }),
                ]);
                const value = health.cpuLoad;
                if (stopped || current !== request) return;
                if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
                    average = undefined;
                    samples = 0;
                    high = false;
                } else {
                    average = average === undefined ? value : average * 0.75 + value * 0.25;
                    samples++;
                    high = high ? average >= 0.55 : samples >= 3 && average >= 0.8;
                }
                setHighLoad(high);
            } catch {
                if (!stopped && current === request) {
                    average = undefined;
                    samples = 0;
                    high = false;
                    setHighLoad(false);
                }
            } finally {
                window.clearTimeout(timeout);
            }
        };
        void poll();
        const interval = window.setInterval(() => void poll(), 5000);
        return () => {
            stopped = true;
            controller?.abort();
            window.clearInterval(interval);
        };
    }, [root.transport]);

    useEffect(() => {
        const track = (x: number, y: number, overChrome: boolean) => {
            const rect = host.current?.getBoundingClientRect();
            if (!rect || !face.current) return;
            const dx = x - (rect.left + rect.width / 2);
            const dy = y - (rect.top + rect.height / 2);
            const distance = Math.hypot(dx, dy);
            setNear(overChrome);
            const scale = overChrome ? (Math.min(distance / 60, 1) * 2.5) / (distance || 1) : 0;
            face.current.style.transform = `translate(${dx * scale}px, ${dy * scale}px)`;
            if (svg.current) {
                const direction = Math.abs(dx) > Math.abs(dy) ? Math.sign(dx) : Math.sign(dy);
                const tilt = overChrome ? direction * Math.min(distance / 45, 16) : 0;
                svg.current.style.transform = `rotate(${tilt}deg)`;
            }
        };
        let pointer: { x: number; y: number; overChrome: boolean } | undefined;
        let focused: Element | null = null;
        let windowFocused = document.hasFocus();
        const update = () => {
            const editor = document.activeElement;
            focused =
                windowFocused &&
                editor instanceof Element &&
                editor.matches('[contenteditable="true"]') &&
                editor.closest('[data-message-composer]')
                    ? editor
                    : null;
            setWatchingComposer(!!focused);
            if (focused) {
                const rect = focused.getBoundingClientRect();
                track(rect.left + rect.width / 2, rect.top + rect.height / 2, true);
            } else if (pointer) {
                track(pointer.x, pointer.y, pointer.overChrome);
            } else {
                reset();
            }
        };
        let native = false;
        let generation = 0;
        const move = (event: PointerEvent) => {
            native = false;
            generation++;
            pointer = {
                x: event.clientX,
                y: event.clientY,
                overChrome: event.target instanceof Element && !!event.target.closest('[data-mascot-chrome]'),
            };
            update();
        };
        const reset = () => {
            if (face.current) face.current.style.transform = '';
            if (svg.current) svg.current.style.transform = '';
            setNear(false);
        };
        const blur = () => {
            windowFocused = false;
            pointer = undefined;
            native = false;
            generation++;
            update();
        };
        const focus = () => {
            windowFocused = true;
            update();
        };
        const leave = (event: PointerEvent) => {
            if (!event.relatedTarget) {
                pointer = undefined;
                update();
            }
        };
        let stopped = false;
        let pending = false;
        const interval = window.setInterval(() => {
            update();
            if (!windowFocused || !window.desktop?.titlePointer || pending) return;
            pending = true;
            const requested = generation;
            void window.desktop
                .titlePointer()
                .then(point => {
                    if (stopped || requested !== generation) return;
                    if (point) {
                        native = true;
                        pointer = { x: point.x, y: point.y, overChrome: true };
                        update();
                    } else if (native) {
                        native = false;
                        pointer = undefined;
                        update();
                    }
                })
                .catch(() => {})
                .finally(() => {
                    pending = false;
                });
        }, 100);
        document.addEventListener('focusin', update);
        document.addEventListener('focusout', update);
        window.addEventListener('pointermove', move);
        window.addEventListener('pointerout', leave);
        window.addEventListener('blur', blur);
        window.addEventListener('focus', focus);
        return () => {
            stopped = true;
            window.clearInterval(interval);
            document.removeEventListener('focusin', update);
            document.removeEventListener('focusout', update);
            window.removeEventListener('pointermove', move);
            window.removeEventListener('pointerout', leave);
            window.removeEventListener('blur', blur);
            window.removeEventListener('focus', focus);
        };
    }, []);

    return (
        <div
            ref={host}
            className={styles.host}
            data-working={working || undefined}
            data-high-load={highLoad || undefined}
            data-default-color={appearance.color === 'Default' || undefined}
            data-expression={
                poked
                    ? 'poked'
                    : celebrating
                      ? 'happy'
                      : starting
                        ? 'starting'
                        : near || watchingComposer
                          ? 'curious'
                          : attention
                            ? 'waiting'
                            : working
                              ? 'working'
                              : 'sleeping'
            }
        >
            <div className={styles.sparks} aria-hidden="true">
                {symbols.map((symbol, index) => (
                    <span
                        key={index}
                        onAnimationIteration={() =>
                            setSymbols(previous => previous.map((value, i) => (i === index ? randomSymbol() : value)))
                        }
                    >
                        <span className={styles.codingSymbol}>{symbol}</span>
                        <span className={styles.sleepSymbol}>{index === 1 ? 'Z' : 'z'}</span>
                    </span>
                ))}
            </div>
            <div ref={pokeMotion} className={styles.pokeMotion} aria-hidden="true">
                <div className={styles.loadLean}>
                    <svg ref={svg} className={styles.mascot} viewBox="0 0 100 100">
                        <path
                            className={styles.cloud}
                            d={shapes[appearance.shape]}
                            style={{ fill: colors[appearance.color] || undefined }}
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
                                    strokeWidth="4.5"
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
                                    <path d="M35 44l7 4-7 4 M65 44l-7 4 7 4" />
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
                                    className={styles.startMouth}
                                    d="M47 60h6"
                                    stroke="currentColor"
                                    strokeWidth="3"
                                    strokeLinecap="round"
                                />
                                <path
                                    className={styles.workingSmile}
                                    d="M46 59q4 4 8-1"
                                    fill="none"
                                    stroke="currentColor"
                                    strokeWidth="3"
                                    strokeLinecap="round"
                                />
                                <path
                                    className={styles.waveMouth}
                                    d="M44 59q2-3 4 0t4 0 4 0"
                                    fill="none"
                                    stroke="currentColor"
                                    strokeWidth="2.5"
                                    strokeLinecap="round"
                                />
                                <circle className={styles.smallMouth} cx="50" cy="59" r="2.5" />
                                <ellipse className={styles.openMouth} cx="50" cy="59" rx="3" ry="4" />
                                <path className={styles.happyMouth} d="M44 57h12a6 6 0 0 1-12 0" />
                            </g>
                        </g>
                    </svg>
                </div>
            </div>
            <button
                type="button"
                className={styles.poke}
                aria-label="Poke mascot"
                onClick={() => {
                    setPoked(true);
                    window.clearTimeout(pokeTimer.current);
                    pokeTimer.current = window.setTimeout(() => setPoked(false), 350);
                    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
                    const target = pokeMotion.current;
                    target?.getAnimations().forEach(animation => animation.cancel());
                    target?.animate(
                        [
                            { transform: 'rotate(0deg) scale(1)' },
                            { transform: 'rotate(-3deg) scale(0.96)' },
                            { transform: 'rotate(1deg) scale(0.99)' },
                            { transform: 'rotate(0deg) scale(1)' },
                        ],
                        { duration: 350, easing: 'ease-in-out' }
                    );
                }}
            />
        </div>
    );
});
