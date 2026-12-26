import { useSampledAnimation } from '@clowdy/components/hooks';
import { cn } from '@clowdy/lib';
import { useRef } from 'react';

import { RUN_STATUS_VIEW } from './runStatus';
import styles from './StatusDot.module.css';

import type { RunStatus } from '@clowdy/protocol';
import type { StatusTone } from './runStatus';

export interface StatusDotProps {
    /** A run's status, or a tone for anything else. */
    status?: RunStatus;
    tone?: StatusTone;
    /** `sm` is a 6px dot, for a mark that stands before a line of text. */
    size?: 'sm';
    className?: string;
}

/** A small colored dot. A working run's dot pulses. */
export function StatusDot({ status, tone, size, className }: StatusDotProps) {
    const ref = useRef<HTMLSpanElement>(null);
    useSampledAnimation(ref, status);

    return (
        <span
            ref={ref}
            aria-hidden
            className={cn(styles.dot, className)}
            data-tone={tone ?? (status ? RUN_STATUS_VIEW[status].tone : 'neutral')}
            data-live={status === 'running' || undefined}
            data-size={size}
        />
    );
}
