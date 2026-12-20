import { cn } from '@clowdy/lib';
import { useEffect, useRef } from 'react';

import styles from './VoiceWaveform.module.css';

export interface VoiceWaveformProps {
    /** The microphone's level now, from 0 to 1 (`Recording.level`, `dictation.level`): read on the waveform's own clock, never drawn by React. */
    level: () => number;
    /** Whether the microphone is live. Off, the bars stop where they were (a clip being transcribed) and fade. Default on. */
    active?: boolean;
    /** A few bars side by side, for a mark the size of an icon (a chat's row), in place of a line that scrolls. */
    compact?: boolean;
    className?: string;
}

/** How often a level is read and added as a bar, in ms. */
export const SAMPLE_MS = 60;
/** The compact mark changes less often: its few bars would flicker. */
export const COMPACT_SAMPLE_MS = 90;
/** The bars of the compact mark. */
export const COMPACT_BARS = 4;

const BAR = 2;
const GAP = 2;
const PITCH = BAR + GAP;
/** The share of the line's start that fades in, so old bars leave softly. */
const FADE = 0.12;
/** The level under which a bar stays a dot: the room's own noise. */
const QUIET = 0.22;
/** The level at which a bar fills the height. */
const LOUD = 0.85;

/**
 * The height of a bar for a level of the meter, from 0 (a dot) to 1 (the whole height). The level is already on a decibel scale (`levelOf`): the
 * room's noise is cut off and the rest is stretched, so speech moves the bars well and silence lies flat.
 */
export function waveAmplitude(level: number): number {
    if (!Number.isFinite(level)) return 0;

    const value = Math.min(1, Math.max(0, (level - QUIET) / (LOUD - QUIET)));

    return value ** 1.2;
}

/** The newest `count` amplitudes, oldest first: the history of a line `count` bars wide after a new reading. */
export function pushBar(bars: readonly number[], amplitude: number, count: number): number[] {
    const next = [...bars, amplitude];

    return next.length > count ? next.slice(next.length - count) : next;
}

/** The order the compact mark shows its latest readings in, so the newest stands inside and the bars do not march in one direction. */
const COMPACT_ORDER = [2, 0, 1, 3];

/** The heights of the compact mark's bars from the latest readings (newest last). */
export function compactBars(bars: readonly number[]): number[] {
    return COMPACT_ORDER.map(age => bars[bars.length - 1 - age] ?? 0);
}

function reducedMotion(): boolean {
    return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/**
 * The voice as a line of bars that moves from right to left, one bar per reading of the microphone's level, like a recorder's: what the person
 * hears is what they see, silence lies flat. `compact` draws a few bars in place, for a mark next to a chat's title. It is decoration (hidden from
 * screen readers): the place that shows it says in words that the microphone records.
 */
export function VoiceWaveform({ level, active = true, compact = false, className }: VoiceWaveformProps) {
    const canvas = useRef<HTMLCanvasElement>(null);
    const bars = useRef<number[]>([]);
    const read = useRef(level);

    read.current = level;

    useEffect(() => {
        const element = canvas.current;

        if (!element) return;

        const context = element.getContext?.('2d') ?? null;
        const still = reducedMotion();
        const sampleMs = compact ? COMPACT_SAMPLE_MS : still ? SAMPLE_MS * 2 : SAMPLE_MS;
        let width = 0;
        let height = 0;
        let count = compact ? COMPACT_BARS : 1;
        let color = 'currentColor';
        let sampledAt = performance.now();
        let frame = 0;
        let readings = 0;

        const measure = () => {
            const rect = element.getBoundingClientRect();
            const ratio = window.devicePixelRatio || 1;

            width = rect.width;
            height = rect.height;
            element.width = Math.max(1, Math.round(width * ratio));
            element.height = Math.max(1, Math.round(height * ratio));
            context?.setTransform(ratio, 0, 0, ratio, 0, 0);
            color = getComputedStyle(element).color || color;
            // One bar more than fits, for the one that slides in at the right edge.
            if (!compact) count = Math.max(1, Math.floor(width / PITCH) + 1);
            if (bars.current.length > count) bars.current = bars.current.slice(bars.current.length - count);
            else if (bars.current.length < count)
                bars.current = [...Array<number>(count - bars.current.length).fill(0), ...bars.current];
        };

        const draw = () => {
            if (!context) return;

            context.clearRect(0, 0, width, height);
            context.fillStyle = color;

            const middle = height / 2;
            const tallest = Math.max(0, height - BAR);

            if (compact) {
                const shown = compactBars(bars.current);
                const start = (width - (shown.length * PITCH - GAP)) / 2;

                shown.forEach((amplitude, index) => {
                    const size = Math.max(BAR, amplitude * tallest + BAR);

                    context.beginPath();
                    context.roundRect(start + index * PITCH, middle - size / 2, BAR, size, BAR / 2);
                    context.fill();
                });

                return;
            }

            // Between two readings the line slides by the part of a bar that time has covered, so it moves smoothly and not by steps.
            const slide = active && !still ? Math.min(1, (performance.now() - sampledAt) / sampleMs) * PITCH : PITCH;
            const history = bars.current;
            const fade = width * FADE;

            for (let age = 0; age < history.length; age++) {
                const x = width - BAR - age * PITCH + PITCH - slide;

                if (x + BAR < 0) break;

                const size = Math.max(BAR, history[history.length - 1 - age]! * tallest + BAR);

                context.globalAlpha = x < fade ? Math.max(0.1, x / fade) : 1;
                context.beginPath();
                context.roundRect(x, middle - size / 2, BAR, size, BAR / 2);
                context.fill();
            }

            context.globalAlpha = 1;
        };

        measure();
        draw();

        const resize =
            typeof ResizeObserver === 'undefined'
                ? undefined
                : new ResizeObserver(() => {
                      measure();
                      draw();
                  });

        resize?.observe(element);

        if (!active) return () => resize?.disconnect();

        const sampler = window.setInterval(() => {
            bars.current = pushBar(bars.current, waveAmplitude(read.current()), count);
            sampledAt = performance.now();
            // The theme can change while recording: the colour is read again now and then, not for every bar.
            if (++readings % 30 === 0) color = getComputedStyle(element).color || color;
            if (compact || still) draw();
        }, sampleMs);

        const animate = () => {
            draw();
            frame = window.requestAnimationFrame(animate);
        };

        if (context && !compact && !still) frame = window.requestAnimationFrame(animate);

        return () => {
            window.clearInterval(sampler);
            window.cancelAnimationFrame(frame);
            resize?.disconnect();
        };
    }, [active, compact]);

    return (
        <span
            className={cn(styles.waveform, compact && styles.compact, className)}
            data-active={active || undefined}
            aria-hidden
        >
            <canvas ref={canvas} className={styles.canvas} />
        </span>
    );
}
