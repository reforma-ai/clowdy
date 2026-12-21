import { type AuthPresentationFrame, animateAuthPresentation } from '@clowdy/components/AuthPresentation';
import { useLayoutEffect, useRef } from 'react';

const FRAME_KEY = 'clowdy-desktop-presentation';

function saveDesktopFrame({ origin, time }: AuthPresentationFrame) {
    const query = new URLSearchParams(window.location.search);
    if (!query.has('desktop') || !query.has('port')) return;
    try {
        window.sessionStorage.setItem(FRAME_KEY, JSON.stringify([origin.x, origin.y, time]));
    } catch {
        // The pattern is decorative when storage is unavailable.
    }
}

function takeDesktopFrame(): AuthPresentationFrame | null {
    try {
        const stored = window.sessionStorage.getItem(FRAME_KEY);
        window.sessionStorage.removeItem(FRAME_KEY);
        const frame: unknown = stored && JSON.parse(stored);
        if (Array.isArray(frame) && frame.length === 3 && frame.every(Number.isFinite)) {
            const [x, y, time] = frame;
            return { origin: { x, y }, time };
        }
    } catch {
        // A missing or invalid frame starts a fresh pattern.
    }
    return null;
}

export function AuthPresentation({ resumeDesktop = false }: { resumeDesktop?: boolean }) {
    const ref = useRef<HTMLCanvasElement>(null);
    const desktopFrame = useRef<AuthPresentationFrame | null | undefined>(undefined);

    useLayoutEffect(() => {
        const canvas = ref.current;
        if (!canvas) return;
        if (!resumeDesktop) return animateAuthPresentation(canvas, { onPageHide: saveDesktopFrame });
        if (desktopFrame.current === undefined) desktopFrame.current = takeDesktopFrame();
        return animateAuthPresentation(canvas, { initialFrame: desktopFrame.current });
    }, [resumeDesktop]);

    return <canvas ref={ref} className="auth-pattern" />;
}
