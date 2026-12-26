import { useSampledAnimation } from '@clowdy/components/hooks';
import { cn } from '@clowdy/lib';
import { useRef } from 'react';

import styles from './WorkingIndicator.module.css';

import type { HTMLAttributes } from 'react';

// The same three pieces as the progress-loader asset, in HTML layers so Chromium can move them without SVG layout.
const PIECE =
    'M4.43432 1.93432L3.06569 0.565685C2.75327 0.253266 2.24673 0.253265 1.93432 0.565685L0.565685 1.93431C0.253266 2.24673 0.253265 2.75327 0.565685 3.06568L1.93431 4.43431C2.24673 4.74673 2.75327 4.74673 3.06568 4.43432L4.43431 3.06569C4.74673 2.75327 4.74673 2.24673 4.43432 1.93432Z';

export function WorkingIndicator({
    size = 12,
    className,
    style,
    ...props
}: HTMLAttributes<HTMLSpanElement> & { size?: number }) {
    const ref = useRef<HTMLSpanElement>(null);
    useSampledAnimation(ref);
    return (
        <span
            {...props}
            ref={ref}
            className={cn(styles.root, className)}
            style={{ ...style, width: size, height: size }}
        >
            {['a', 'b', 'c'].map(piece => (
                <span key={piece} id={`progress-loader-${piece}`} className={styles.piece} data-piece={piece}>
                    <svg viewBox="0 0 12 12" aria-hidden="true">
                        <path d={PIECE} fill="currentColor" />
                    </svg>
                </span>
            ))}
        </span>
    );
}
