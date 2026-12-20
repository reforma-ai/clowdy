import { Chip } from '@clowdy/components/Chip';

import styles from './Backends.module.css';

import type { ChipTone } from '@clowdy/components/Chip';
import type { ReactNode } from 'react';

/** The title of a row: a mark, the name and, after it, a chip (the status, or a marker such as This computer). */
export function RowTitle({
    icon,
    name,
    chips = [],
}: {
    icon?: ReactNode;
    name: string;
    chips?: { label: string; tone?: ChipTone }[];
}) {
    return (
        <span className={styles.title}>
            {icon && (
                <span className={styles.icon} aria-hidden>
                    {icon}
                </span>
            )}
            <span className={styles.name}>{name}</span>
            {chips.map(chip => (
                <Chip key={chip.label} tone={chip.tone} size="xs" shape="pill">
                    {chip.label}
                </Chip>
            ))}
        </span>
    );
}
