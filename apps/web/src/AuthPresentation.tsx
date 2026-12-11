import { useEffect, useRef } from 'react';

import styles from './AuthCard.module.css';
import {
    DOT_FIELD,
    dotFieldModulation,
    dotFieldOrigin,
    dotFieldPitch,
    dotFieldRadius,
    pointerHoldMs,
    pointerReach,
    pointerStrength,
} from './dotFieldLayout';

/** The Reforma DesignDirection loading field, using its native 2D geometry, noise and cursor heat. */
export function AuthPresentation() {
    const ref = useRef<HTMLCanvasElement>(null);

    useEffect(() => {
        const canvas = ref.current;
        if (!canvas) return;
        const context = canvas.getContext('2d');
        if (!context) return;

        const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
        const origin = dotFieldOrigin();
        const pointer = { x: 0, y: 0, inside: false };
        let width = 0;
        let height = 0;
        let pitch = 16;
        let columns = 0;
        let rows = 0;
        let heat = new Float32Array(0);
        let hold = new Float32Array(0);
        let frame = 0;
        let previous = 0;
        let ambientTime = 0;

        function draw(delta: number) {
            if (!context || !width || !height) return;
            const style = getComputedStyle(canvas!);
            const figure = style.getPropertyValue('--dot-field-figure').trim();
            context.clearRect(0, 0, width, height);
            context.fillStyle = figure;
            ambientTime += delta / 1000;

            for (let row = 0; row < rows; row++) {
                for (let column = 0; column < columns; column++) {
                    const key = row * columns + column;
                    const x = (column + 0.5) * pitch;
                    const y = (row + 0.5) * pitch;
                    const peak = pointer.inside
                        ? pointerStrength(
                              Math.hypot(x - pointer.x, y - pointer.y),
                              pointerReach(x, y, pitch, ambientTime, origin)
                          )
                        : 0;
                    if (peak > 0 && peak >= heat[key]!) {
                        heat[key] = Math.min(peak, heat[key]! + (delta / 1000) * DOT_FIELD.pointer.growthPerSecond);
                        hold[key] = pointerHoldMs(column, row);
                    } else if (hold[key]! > 0) {
                        hold[key] = hold[key]! - delta;
                    } else {
                        heat[key] = Math.max(0, heat[key]! - delta / DOT_FIELD.pointer.linger.fadeOutMs);
                    }
                    const idle = dotFieldModulation(x, y, pitch, ambientTime, DOT_FIELD.noise.contrast, origin);
                    const strength = idle + (1 - idle) * heat[key]!;
                    const size = Math.min(
                        dotFieldRadius(pitch) * DOT_FIELD.figures.maxScale * strength,
                        (pitch * (1 - DOT_FIELD.figures.minGapRatio)) / 2
                    );

                    if (size <= 0) continue;
                    const shape = (((column * 73856093) ^ (row * 19349663)) >>> 0) % 3;
                    context.beginPath();
                    if (shape === 0) {
                        context.rect(x - size, y - size, size * 2, size * 2);
                    } else if (shape === 1) {
                        context.moveTo(x - size, y - size);
                        context.lineTo(x, y - size);
                        context.arc(x, y, size, -Math.PI / 2, Math.PI / 2);
                        context.lineTo(x - size, y + size);
                    } else {
                        context.moveTo(x - size, y - size);
                        context.arc(x - size, y + size, size * 2, -Math.PI / 2, 0);
                        context.lineTo(x - size, y + size);
                    }
                    context.fill();
                }
            }
        }

        function tick(now: number) {
            if (previous === 0) previous = now;
            const elapsed = now - previous;
            if (elapsed >= DOT_FIELD.frameIntervalMs) {
                draw(Math.min(elapsed, 100));
                previous = now;
            }
            frame = requestAnimationFrame(tick);
        }

        function restart() {
            cancelAnimationFrame(frame);
            previous = 0;
            if (motion.matches) {
                pointer.inside = false;
                heat.fill(0);
                hold.fill(0);
            }
            draw(0);
            if (!motion.matches && width && height && !document.hidden) frame = requestAnimationFrame(tick);
        }

        function resize() {
            if (!canvas || !context) return;
            width = canvas.clientWidth;
            height = canvas.clientHeight;
            const scale = Math.min(window.devicePixelRatio || 1, 2);
            canvas.width = Math.round(width * scale);
            canvas.height = Math.round(height * scale);
            context.setTransform(scale, 0, 0, scale, 0, 0);
            pitch = dotFieldPitch(width, height);
            columns = Math.ceil(width / pitch) + 1;
            rows = Math.ceil(height / pitch) + 1;
            heat = new Float32Array(columns * rows);
            hold = new Float32Array(columns * rows);
            restart();
        }

        function move(event: PointerEvent) {
            if (motion.matches || event.pointerType === 'touch' || !canvas) return;
            const bounds = canvas.getBoundingClientRect();
            pointer.x = event.clientX - bounds.left;
            pointer.y = event.clientY - bounds.top;
            pointer.inside = pointer.x >= 0 && pointer.x <= width && pointer.y >= 0 && pointer.y <= height;
        }
        function leave() {
            pointer.inside = false;
        }

        const observer = new ResizeObserver(resize);
        observer.observe(canvas);
        const theme = new MutationObserver(restart);
        theme.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
        motion.addEventListener('change', restart);
        document.addEventListener('visibilitychange', restart);
        window.addEventListener('pointermove', move, { passive: true });
        document.documentElement.addEventListener('pointerleave', leave);
        resize();

        return () => {
            cancelAnimationFrame(frame);
            observer.disconnect();
            theme.disconnect();
            motion.removeEventListener('change', restart);
            document.removeEventListener('visibilitychange', restart);
            window.removeEventListener('pointermove', move);
            document.documentElement.removeEventListener('pointerleave', leave);
        };
    }, []);

    return <canvas ref={ref} className={styles.pattern} />;
}
