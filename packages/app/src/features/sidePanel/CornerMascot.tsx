import { useSampledAnimation } from '@clowdy/components/hooks';
import * as m from '@clowdy/i18n/messages';
import { observer } from 'mobx-react-lite';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';

import { useRootStore } from '../../stores';
import styles from './CornerMascot.module.css';
import { colors, NO_MASCOT_SHAPE, shapes, useMascotAppearance } from './mascotAppearance';

/** The height of the title band, which the main process answers for: `titlePointer` is `null` below it. */
const TITLE_BAND_HEIGHT = 44;
/** How many polls that found the pointer where it was before it takes to look for it less often, and then least often. */
const STILL_FAST = 20;
const STILL_SLOW = 60;
/**
 * How often the main process is asked while the page has seen the pointer over its content below the band. The page cannot tell when the pointer moves from there onto
 * the band's drag region (no event comes), so a slow look keeps the face following it there.
 */
const SEEN_POLL_MS = 300;
/** The eyes of an awake mascot blink for this long, this long after the expression began, and then again this long after each blink began. */
const BLINK_MS = 240;
const BLINK_AT_MS = 2760;
const BLINK_EVERY_MS = 6000;
const codingSymbols = ['<', '!', '/', '~', '$', '&', '*', '#', '(', ')', '>'];
const randomSymbol = () => codingSymbols[Math.floor(Math.random() * codingSymbols.length)];

export function CornerMascot({ placement }: { placement?: 'title' }) {
    const { shape, color } = useMascotAppearance();
    if (shape === NO_MASCOT_SHAPE) {
        // Keep the rail's tabs in place. Title band controls use the freed space.
        return placement === 'title' ? null : <div className={styles.host} aria-hidden="true" />;
    }

    return <AnimatedMascot placement={placement} shape={shape} color={color} />;
}

const AnimatedMascot = observer(function AnimatedMascot({
    placement,
    shape,
    color,
}: {
    placement?: 'title';
    shape: keyof typeof shapes;
    color: keyof typeof colors;
}) {
    const root = useRootStore();
    // The mascot tires with the computer it sits on, whichever device the open chat works on.
    const healthTransport = root.cloudOnly ? undefined : root.computer;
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
    const eyes = useRef<SVGGElement>(null);
    const host = useRef<HTMLDivElement>(null);
    const curiousFrom = useRef<{ element: SVGElement; from: Keyframe }[]>([]);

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
        if (!healthTransport) {
            setHighLoad(false);
            return;
        }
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
                    healthTransport.getHealth(active.signal),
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
    }, [healthTransport]);

    useEffect(() => {
        let faceTransform = '';
        let svgTransform = '';
        // Writes only what changed: an unchanged value still costs a parse and a style check.
        const setTransforms = (look: string, tilt: string) => {
            if (look !== faceTransform && face.current) {
                faceTransform = look;
                face.current.style.transform = look;
            }
            if (tilt !== svgTransform && svg.current) {
                svgTransform = tilt;
                svg.current.style.transform = tilt;
            }
        };
        const track = (x: number, y: number, overChrome: boolean) => {
            const rect = host.current?.getBoundingClientRect();
            if (!rect || !face.current) return;
            const dx = x - (rect.left + rect.width / 2);
            const dy = y - (rect.top + rect.height / 2);
            const distance = Math.hypot(dx, dy);
            if (
                overChrome &&
                host.current?.dataset.expression === 'working' &&
                curiousFrom.current.length === 0 &&
                !window.matchMedia('(prefers-reduced-motion: reduce)').matches
            ) {
                // The working keyframes stop on hover. Preserve their current frame before changing expression.
                curiousFrom.current = Array.from(face.current.children, child => {
                    const element = child as SVGElement;
                    const { opacity, transform } = getComputedStyle(element);
                    return { element, from: { opacity, transform } };
                });
            }
            setNear(overChrome);
            const scale = overChrome ? (Math.min(distance / 60, 1) * 2.5) / (distance || 1) : 0;
            const direction = Math.abs(dx) > Math.abs(dy) ? Math.sign(dx) : Math.sign(dy);
            const tilt = overChrome ? direction * Math.min(distance / 45, 16) : 0;
            setTransforms(`translate(${dx * scale}px, ${dy * scale}px)`, `rotate(${tilt}deg)`);
        };
        const reset = () => {
            setTransforms('', '');
            setNear(false);
        };
        let pointer: { x: number; y: number; overChrome: boolean } | undefined;
        let focused: Element | null = null;
        let watching = false;
        let windowFocused = document.hasFocus();
        let native = false;
        let generation = 0;
        // What the face follows while the composer holds the focus: the box of the editor and the box of the mascot.
        const resizes = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(() => update());
        let observed: Element | null = null;
        const observe = (editor: Element | null) => {
            if (editor === observed) return;
            resizes?.disconnect();
            observed = editor;
            if (!editor) return;
            resizes?.observe(editor);
            if (host.current) resizes?.observe(host.current);
        };
        function update() {
            const editor = document.activeElement;
            focused =
                windowFocused &&
                editor instanceof Element &&
                editor.matches('[contenteditable="true"]') &&
                editor.closest('[data-message-composer]')
                    ? editor
                    : null;
            if (watching !== !!focused) {
                watching = !!focused;
                setWatchingComposer(watching);
            }
            observe(focused);
            if (focused) {
                const rect = focused.getBoundingClientRect();
                track(rect.left + rect.width / 2, rect.top + rect.height / 2, true);
            } else if (pointer) {
                track(pointer.x, pointer.y, pointer.overChrome);
            } else {
                reset();
            }
            plan();
        }
        // The pointer over the drag region of the title band delivers no events to the page, so the main process is asked where it is. The face looks at
        // the composer while it holds the focus, and then nothing is asked. A pointer seen moving over the page below the band says where it is, but not when
        // it moves onto the band's drag region, so it is looked for at a slow pace in the meantime.
        const pointerKnown = () => !!pointer && !native && pointer.y >= TITLE_BAND_HEIGHT;
        const needsNative = () =>
            windowFocused && !focused && document.visibilityState !== 'hidden' && !!window.desktop?.titlePointer;
        let poll: number | undefined;
        let pollDelay = 0;
        let pending = false;
        let still = 0;
        let stopped = false;
        function plan() {
            if (stopped || pending) return;
            if (!needsNative()) {
                window.clearTimeout(poll);
                poll = undefined;
                return;
            }
            // A pointer that has not moved for a while is looked for less often.
            const delay = pointerKnown() ? SEEN_POLL_MS : still < STILL_FAST ? 100 : still < STILL_SLOW ? 250 : 500;
            if (poll !== undefined && pollDelay <= delay) return;
            window.clearTimeout(poll);
            pollDelay = delay;
            poll = window.setTimeout(ask, delay);
        }
        function ask() {
            poll = undefined;
            const titlePointer = window.desktop?.titlePointer;
            if (stopped || pending || !titlePointer || !needsNative()) return;
            pending = true;
            const requested = generation;
            const before = pointer && native ? `${pointer.x},${pointer.y}` : '';
            void titlePointer()
                .then(point => {
                    if (stopped || requested !== generation) return;
                    if (point) {
                        native = true;
                        pointer = { x: point.x, y: point.y, overChrome: true };
                        still = before === `${point.x},${point.y}` ? still + 1 : 0;
                        update();
                    } else if (native) {
                        native = false;
                        pointer = undefined;
                        still = 0;
                        update();
                    } else {
                        still++;
                    }
                })
                .catch(() => {})
                .finally(() => {
                    pending = false;
                    plan();
                });
        }
        const move = (event: PointerEvent) => {
            native = false;
            generation++;
            still = 0;
            pointer = {
                x: event.clientX,
                y: event.clientY,
                overChrome: event.target instanceof Element && !!event.target.closest('[data-mascot-chrome]'),
            };
            update();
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
            still = 0;
            update();
        };
        const leave = (event: PointerEvent) => {
            if (!event.relatedTarget) {
                pointer = undefined;
                still = 0;
                update();
            }
        };
        const visibility = () => {
            still = 0;
            update();
        };
        document.addEventListener('focusin', update);
        document.addEventListener('focusout', update);
        document.addEventListener('visibilitychange', visibility);
        window.addEventListener('pointermove', move);
        window.addEventListener('pointerout', leave);
        window.addEventListener('blur', blur);
        window.addEventListener('focus', focus);
        window.addEventListener('resize', update);
        update();
        return () => {
            stopped = true;
            window.clearTimeout(poll);
            resizes?.disconnect();
            document.removeEventListener('focusin', update);
            document.removeEventListener('focusout', update);
            document.removeEventListener('visibilitychange', visibility);
            window.removeEventListener('pointermove', move);
            window.removeEventListener('pointerout', leave);
            window.removeEventListener('blur', blur);
            window.removeEventListener('focus', focus);
            window.removeEventListener('resize', update);
        };
    }, []);

    const expression = poked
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
                  : 'sleeping';
    useLayoutEffect(() => {
        const frames = curiousFrom.current;
        curiousFrom.current = [];
        if (expression !== 'curious') return;

        const animations = frames.flatMap(({ element, from }) => {
            if (!from.opacity || !from.transform) return [];
            const visible =
                element.classList.contains(styles.openEyes!) || element.classList.contains(styles.smallMouth!);
            const animation = element.animate?.(
                [from, { opacity: visible ? 1 : 0, transform: visible ? 'none' : 'scale(0.8)' }],
                { duration: 260, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' }
            );
            return animation ? [animation] : [];
        });
        return () => animations.forEach(animation => animation.cancel());
    }, [expression]);

    // High load and work start and stop effects of their own within one expression.
    useSampledAnimation(host, `${expression}:${highLoad}:${working}`);

    const blinks = expression === 'curious' || expression === 'waiting';

    // An animation that runs for ever draws the page on every frame of the display, so the blink is played when it comes.
    useEffect(() => {
        if (!blinks) return;
        const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
        const group = eyes.current;
        let timer: number;
        let blinking: Animation | undefined;
        const blink = () => {
            if (motion.matches || document.visibilityState === 'hidden') return;
            const bounds = host.current?.getBoundingClientRect();
            const offscreen =
                bounds &&
                (bounds.right < 0 || bounds.bottom < 0 || bounds.left > innerWidth || bounds.top > innerHeight);
            if (offscreen) {
                timer = window.setTimeout(blink, BLINK_EVERY_MS);
                return;
            }
            blinking = group?.animate?.(
                [
                    { transform: 'scaleY(1)', easing: 'ease' },
                    { transform: 'scaleY(0.08)', easing: 'ease' },
                    { transform: 'scaleY(1)' },
                ],
                { duration: BLINK_MS }
            );
            timer = window.setTimeout(blink, BLINK_EVERY_MS);
        };
        const resumeBlink = () => {
            window.clearTimeout(timer);
            blinking?.cancel();
            if (!motion.matches && document.visibilityState !== 'hidden') timer = window.setTimeout(blink, BLINK_AT_MS);
        };
        document.addEventListener('visibilitychange', resumeBlink);
        motion.addEventListener('change', resumeBlink);
        resumeBlink();

        return () => {
            document.removeEventListener('visibilitychange', resumeBlink);
            motion.removeEventListener('change', resumeBlink);
            window.clearTimeout(timer);
            // Only the blink: the eyes' own CSS transition and the reading of the working face start with the expression this cleanup runs for, and `getAnimations()` would cancel them too.
            blinking?.cancel();
        };
    }, [blinks]);

    return (
        <div
            ref={host}
            className={styles.host}
            data-placement={placement}
            data-mascot-chrome=""
            data-working={working || undefined}
            data-high-load={highLoad || undefined}
            data-default-color={color === 'Default' || undefined}
            data-expression={expression}
        >
            <div className={styles.sparks} aria-hidden="true">
                {symbols.map((symbol, index) => (
                    <span
                        key={index}
                        onAnimationIteration={() => {
                            // Asleep, only the z shows: a new symbol would draw the card again for nothing.
                            if (host.current?.dataset.expression === 'sleeping') return;
                            setSymbols(previous => previous.map((value, i) => (i === index ? randomSymbol() : value)));
                        }}
                    >
                        <span className={styles.codingSymbol}>{symbol}</span>
                        <span className={styles.sleepSymbol}>{index === 1 ? 'Z' : 'z'}</span>
                    </span>
                ))}
            </div>
            <div ref={pokeMotion} className={styles.pokeMotion} aria-hidden="true">
                <div className={styles.loadLean}>
                    <svg ref={svg} className={styles.mascot} viewBox="0 0 100 100">
                        <path className={styles.cloud} d={shapes[shape]} style={{ fill: colors[color] || undefined }} />
                        <g transform={placement === 'title' ? 'translate(4 4)' : 'translate(-4 4)'}>
                            <g ref={face} className={styles.face}>
                                <g ref={eyes} className={styles.openEyes}>
                                    <ellipse cx="40" cy="48" rx="3" ry="4" />
                                    <ellipse cx="60" cy="48" rx="3" ry="4" />
                                </g>
                                <g
                                    className={styles.closedEyes}
                                    fill="none"
                                    stroke="currentColor"
                                    strokeWidth="3.5"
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
                                    <path d="M36 36l8 3 M56 39l8-3" />
                                </g>
                                <path
                                    className={styles.startMouth}
                                    d="M47 60h6"
                                    stroke="currentColor"
                                    strokeWidth="3"
                                    strokeLinecap="round"
                                />
                                <path
                                    className={styles.neutralMouth}
                                    d="M47 59h6"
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
                                <path
                                    className={styles.happyMouth}
                                    d="M45 57q5 7 10 0"
                                    fill="none"
                                    stroke="currentColor"
                                    strokeWidth="3.5"
                                    strokeLinecap="round"
                                />
                            </g>
                        </g>
                    </svg>
                </div>
            </div>
            <button
                type="button"
                className={styles.poke}
                aria-label={m.desktop_workspace_poke_mascot()}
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
