import { SettingsLayout as DesktopSettings } from '@clowdy/components/SettingsLayout';

import styles from './AdminSettings.module.css';

import type { ComponentProps } from 'react';

/** Web administration uses Reforma Front's surface cards and roomier rows */
export const SettingsLayout = {
    ...DesktopSettings,
    Page: ({
        className = '',
        children,
        description,
    }: ComponentProps<typeof DesktopSettings.Page> & { className?: string }) => (
        <div className={className}>
            <DesktopSettings.Page description={description}>{children}</DesktopSettings.Page>
        </div>
    ),
    Card: ({ className = '', ...props }: ComponentProps<typeof DesktopSettings.Card>) => (
        <DesktopSettings.Card {...props} className={`${styles.card} ${className}`} />
    ),
    Row: ({ className = '', ...props }: ComponentProps<typeof DesktopSettings.Row>) => (
        <DesktopSettings.Row {...props} className={`${styles.row} ${className}`} />
    ),
};
