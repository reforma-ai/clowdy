import * as m from '@clowdy/i18n/messages';
import { cn } from '@clowdy/lib';
import { observer } from 'mobx-react-lite';
import { type ComponentType, type HTMLAttributes, lazy, Suspense } from 'react';

import styles from './Loader.module.css';

import type { SpinnerSize } from '../Spinner/Spinner';

export type LoaderSize = SpinnerSize;

export type LoaderProps = {
    size?: LoaderSize;
    className?: string;
    /** Omit the standalone `role="status"` region when an outer wrapper (such as `ScreenLoader` or `PanelLoadingState`) announces the status text. */
    decorative?: boolean;
} & Omit<HTMLAttributes<HTMLDivElement>, 'children'>;

/** Frame 0 of `reforma-loader.json`, shown immediately while the lazy Lottie player chunk resolves. */
function StaticMark() {
    return (
        <svg viewBox="0 0 80 80" aria-hidden="true">
            <g fill="#e67a5d" opacity="0.8">
                <rect x="6" y="6" width="29.4667" height="29.4667" />
                <circle cx="20.7334" cy="59.2666" r="14.7334" />
                <path d="M44.5332 6H59.2665A14.7334 14.7334 0 0 1 73.9999 20.7333A14.7334 14.7334 0 0 1 59.2665 35.4667H44.5332Z" />
                <path d="M44.5332 44.5332A29.4667 29.4667 0 0 1 73.9999 73.9999H44.5332Z" />
            </g>
        </svg>
    );
}

// The animation and the Lottie player load on first use, so a screen that never waits does not carry them.
// A player that cannot start (no canvas, as in a test environment) leaves the loader empty: a loader must never be what breaks a screen.
async function loadLottieMark(): Promise<{ default: ComponentType }> {
    try {
        const [{ Lottie }, animation] = await Promise.all([import('../Lottie'), import('./reforma-loader.json')]);
        const animationData = (animation as { default?: unknown }).default ?? animation;

        function Mark() {
            return <Lottie animationData={animationData} loop autoplay aria-hidden />;
        }

        return { default: Mark };
    } catch {
        return { default: () => null };
    }
}

const LottieMark = lazy(loadLottieMark);

/**
 * The brand mark as a loading animation (Lottie), forked from Reforma: it is the loader for a screen, a page or a panel that waits.
 * For something small and inline (a button, a line of text) use `Spinner`. The animation file is Reforma's mark for now: swap `reforma-loader.json` for Clowdy's.
 */
export const Loader = observer(function Loader({
    size = 'inherit',
    className,
    decorative = false,
    ...props
}: LoaderProps) {
    const accessibilityProps = decorative
        ? ({ 'aria-hidden': true } as const)
        : ({ role: 'status', 'aria-label': m.common_loading() } as const);

    return (
        <div {...accessibilityProps} className={cn(styles.root, className)} data-size={size} {...props}>
            <Suspense fallback={<StaticMark />}>
                <LottieMark />
            </Suspense>
        </div>
    );
});

Loader.displayName = 'Loader';
