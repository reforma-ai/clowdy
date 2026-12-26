import { useEffect } from 'react';

import type { RefObject } from 'react';

/**
 * Paint-bound effects share one clock instead of waking the renderer on every display frame. 24 steps a second still read as motion: at 12 a shimmer and a spinner stutter for 5% less of a
 * core, and at the display rate a working window spends three times as much of the GPU process.
 */
const STEP_MS = 1000 / 24;
interface CapturedAnimation {
    animation: Animation;
    time: number;
    started: number;
    canceled: boolean;
    onCancel: () => void;
}
interface Effect {
    element: Element;
    animations: CapturedAnimation[];
    visible: boolean;
    seen: boolean;
    capture: () => CapturedAnimation[];
}
const effects = new Set<Effect>();
let timer: ReturnType<typeof setTimeout> | undefined;
let intersection: IntersectionObserver | undefined;

function tick() {
    timer = undefined;
    if (document.visibilityState === 'hidden') return;
    const now = performance.now();
    let active = false;
    for (const effect of effects) {
        if (!effect.visible) continue;
        // CSSAnimation getters flush pending style. Cancellation is recorded by an event instead of read between writes.
        for (const captured of effect.animations) {
            if (captured.canceled) continue;
            active = true;
            captured.animation.currentTime = captured.time + now - captured.started;
        }
    }
    if (active) timer = setTimeout(tick, Math.ceil(STEP_MS - (performance.now() % STEP_MS)));
}

function wake() {
    clearTimeout(timer);
    timer = undefined;
    // Let all visibility/media-query listeners finish replacing their animations before sampling any of them.
    timer = setTimeout(tick, Math.ceil(STEP_MS - (performance.now() % STEP_MS)));
}

function release(animations: CapturedAnimation[]) {
    for (const captured of animations) captured.animation.removeEventListener('cancel', captured.onCancel);
}

/**
 * Keep the exact keyframes of a paint-bound CSS effect, sampled at 24 Hz. The browser's per-frame animation is paused;
 * the shared clock sleeps when its effects are outside the viewport or the window is hidden. Compositor-only perpetual
 * effects keep the GPU drawing at the display rate, so their clock is sampled too.
 * `key` captures a new set of CSS animations when the component changes expression.
 */
export function useSampledAnimation(ref: RefObject<Element | null>, key?: string, subtree = true): void {
    useEffect(() => {
        const element = ref.current;
        if (!element?.getAnimations) return;
        const motion = window.matchMedia?.('(prefers-reduced-motion: reduce)');
        const capture = () => {
            // Flush media-query changes before looking at the old animation objects in refresh().
            const animations = element.getAnimations({ subtree });
            if (motion?.matches) return [];
            return animations
                .filter(animation => animation instanceof CSSAnimation)
                .map(animation => {
                    const time = Number(animation.currentTime ?? 0);
                    animation.pause();
                    const captured: CapturedAnimation = {
                        animation,
                        time,
                        started: performance.now(),
                        canceled: false,
                        onCancel: () => {
                            captured.canceled = true;
                        },
                    };
                    animation.addEventListener('cancel', captured.onCancel, { once: true });
                    return captured;
                });
        };
        const effect: Effect = {
            element,
            animations: capture(),
            capture,
            seen: false,
            // Wait for intersection rather than measuring layout on attachment.
            visible: typeof IntersectionObserver === 'undefined',
        };
        if (effects.size === 0) {
            document.addEventListener('visibilitychange', wake);
            if (typeof IntersectionObserver !== 'undefined') {
                intersection = new IntersectionObserver(entries => {
                    for (const entry of entries) {
                        for (const observed of effects) {
                            if (observed.element !== entry.target) continue;
                            if (entry.isIntersecting && !observed.visible && observed.seen) {
                                // display:none cancels CSS animations; showing the panel creates new objects.
                                release(observed.animations);
                                observed.animations = observed.capture();
                            }
                            observed.visible = entry.isIntersecting;
                            observed.seen = true;
                        }
                    }
                    wake();
                });
            }
        }
        const refresh = () => {
            release(effect.animations);
            if (motion?.matches) for (const captured of effect.animations) captured.animation.cancel();
            effect.animations = capture();
            wake();
        };
        motion?.addEventListener('change', refresh);
        effects.add(effect);
        intersection?.observe(element);
        wake();
        return () => {
            motion?.removeEventListener('change', refresh);
            effects.delete(effect);
            intersection?.unobserve(element);
            release(effect.animations);
            if (element.isConnected)
                for (const { animation, canceled } of effect.animations) {
                    if (!canceled && animation.playState !== 'idle') animation.play();
                }
            if (effects.size === 0) {
                clearTimeout(timer);
                timer = undefined;
                intersection?.disconnect();
                intersection = undefined;
                document.removeEventListener('visibilitychange', wake);
            }
        };
    }, [ref, key, subtree]);
}
