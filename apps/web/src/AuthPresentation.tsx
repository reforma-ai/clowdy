import { animateAuthPresentation } from '@clowdy/components/AuthPresentation';
import { useEffect, useRef } from 'react';

export function AuthPresentation() {
    const ref = useRef<HTMLCanvasElement>(null);

    useEffect(() => {
        if (ref.current) return animateAuthPresentation(ref.current);
    }, []);

    return <canvas ref={ref} className="auth-pattern" />;
}
