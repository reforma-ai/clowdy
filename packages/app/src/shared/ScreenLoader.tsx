import { Loader, type LoaderSize } from '@clowdy/components/Loader';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { cn } from '@clowdy/lib';

import styles from './ScreenLoader.module.css';

export interface ScreenLoaderProps {
    label?: string;
    size?: LoaderSize;
    fullScreen?: boolean;
    className?: string;
}

/** Centered inline Reforma brand loader with an optional single-phrase stage label. */
export function ScreenLoader({ label, size = 'xs', fullScreen = false, className }: ScreenLoaderProps) {
    return (
        <div
            role="status"
            aria-label={label ? undefined : m.common_loading()}
            className={cn(styles.root, fullScreen && styles.fullScreen, className)}
        >
            <Loader size={size} decorative />
            {label && <Text color="secondary">{label}</Text>}
        </div>
    );
}
