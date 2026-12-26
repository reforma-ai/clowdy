import * as m from '@clowdy/i18n/messages';
import { cn } from '@clowdy/lib';
import { observer } from 'mobx-react-lite';
import { useRef } from 'react';

import { useSampledAnimation } from '../hooks/useSampledAnimation';
import styles from './Spinner.module.css';

import type { HTMLAttributes } from 'react';

export type SpinnerSize = 'xxs' | 'xs' | 'sm' | 'md' | 'lg' | 'xl' | 'xxl' | 'inherit' | 'unset';

export interface SpinnerProps extends HTMLAttributes<HTMLDivElement> {
    size?: SpinnerSize;
    className?: string;
}

function SpinnerMark() {
    const rotation = useRef<HTMLSpanElement>(null);
    const arc = useRef<SVGCircleElement>(null);
    useSampledAnimation(rotation, undefined, false);
    useSampledAnimation(arc);

    return (
        <span ref={rotation} className={styles.rotation}>
            <svg className={styles.spinner} viewBox="0 0 32 32" fill="none" aria-hidden="true">
                <circle className={styles.track} cx="16" cy="16" r="14" />
                <circle ref={arc} className={styles.arc} cx="16" cy="16" r="14" />
            </svg>
        </span>
    );
}

export const Spinner = observer(function Spinner({ size = 'inherit', className, ...props }: SpinnerProps) {
    return (
        <div
            role="status"
            aria-label={m.common_loading()}
            className={cn(styles.root, className)}
            data-size={size}
            {...props}
        >
            <SpinnerMark />
        </div>
    );
});

Spinner.displayName = 'Spinner';
