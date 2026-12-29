import { cn } from '@clowdy/lib';
import { type HTMLAttributes } from 'react';

import styles from './StreamCard.module.css';

export interface StreamPlateProps extends HTMLAttributes<HTMLDivElement> {
    /** `lg` for a request that brings its own heading and buttons, `sm` for a form that brings its own bands. */
    size: 'sm' | 'lg';
    /** It is over: the same frame, without the plate. */
    settled?: boolean;
}

/** The frame of what the run waits on in the stream (a question, a request for permission): it stands out of the line of tool calls. */
export function StreamPlate({ size, settled, className, ...props }: StreamPlateProps) {
    return (
        <div
            {...props}
            className={cn(styles.plate, className)}
            data-size={size}
            data-settled={settled ? '' : undefined}
        />
    );
}
