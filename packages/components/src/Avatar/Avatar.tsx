import { cn } from '@clowdy/lib';
import { useState } from 'react';

import { Show } from '../Show';
import { Text } from '../Text';
import styles from './Avatar.module.css';

import type { HTMLAttributes, ReactNode, Ref } from 'react';

export type AvatarSize = 'xxs' | 'sm' | 'md';

export interface AvatarProps extends Omit<HTMLAttributes<HTMLDivElement>, 'title' | 'onError'> {
    ref?: Ref<HTMLDivElement>;
    size?: AvatarSize;
    color?: 'secondary' | 'primary';
    rounded?: boolean;
    src?: string;
    alt?: string;
    /** Called when the image fails to load. */
    onError?: () => void;
    fallback?: ReactNode;
    title?: ReactNode;
    description?: ReactNode;
    className?: string;
}

export function Avatar({
    size = 'md',
    color = 'secondary',
    rounded,
    src,
    alt,
    onError,
    fallback,
    title,
    description,
    className,
    ...attrs
}: AvatarProps) {
    const [failedSrc, setFailedSrc] = useState<string | null>(null);
    const showImage = Boolean(src) && failedSrc !== src;
    const hasText = title != null || description != null;

    const avatarNode = (
        <div data-size={size} data-color={color} data-rounded={rounded} className={styles.avatar}>
            <Show when={showImage}>
                <img
                    src={src}
                    alt={alt}
                    className={styles.image}
                    referrerPolicy="no-referrer"
                    onError={() => {
                        setFailedSrc(src ?? null);
                        onError?.();
                    }}
                />
            </Show>

            <Show when={!showImage}>
                <div className={styles.fallback}>{fallback}</div>
            </Show>
        </div>
    );

    if (!hasText) {
        return (
            <div className={cn(styles.root, className)} {...attrs}>
                {avatarNode}
            </div>
        );
    }

    return (
        <div className={cn(styles.root, styles.withInfo, className)} {...attrs}>
            {avatarNode}

            <div className={styles.infoBlock}>
                <Show when={title != null}>
                    <Text variant="heading-5" truncate>
                        {title}
                    </Text>
                </Show>
                <Show when={description != null}>
                    <Text variant="sm" color="secondary" truncate>
                        {description}
                    </Text>
                </Show>
            </div>
        </div>
    );
}

Avatar.displayName = 'Avatar';
