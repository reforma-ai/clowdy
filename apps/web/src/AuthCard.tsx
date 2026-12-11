import { Button, type ButtonProps } from '@clowdy/components/Button';
import { Input, type InputProps } from '@clowdy/components/Input';
import { Text } from '@clowdy/components/Text';

import styles from './AuthCard.module.css';
import { AuthPresentation } from './AuthPresentation';

import type { ReactNode } from 'react';

export { styles as authStyles };

/** The shared authentication shell for sign-in, account setup, invitations and desktop consent. */
export function AuthCard({ title, caption, children }: { title: string; caption?: ReactNode; children: ReactNode }) {
    return (
        <main className={styles.page}>
            <div className={styles.card}>
                <div className={styles.brand}>
                    <span className={styles.brandIcon} aria-hidden="true" />
                    <Text variant="heading-3">Clowdy</Text>
                </div>
                <div className={styles.body} key={title}>
                    <header className={styles.header}>
                        <h1 className={styles.heading}>{title}</h1>
                        {caption && <div className={styles.caption}>{caption}</div>}
                    </header>
                    {children}
                </div>
            </div>
            <div className={styles.presentation} aria-hidden="true">
                <AuthPresentation />
            </div>
        </main>
    );
}

/** A large authentication field with an accessible name and optional help. */
export function AuthField({ label, description, ...input }: { label: string; description?: string } & InputProps) {
    return (
        <div className={styles.field}>
            <Input {...input} size="lg" variant="bordered" placeholder={label} aria-label={label} />
            {description && (
                <Text variant="sm" color="secondary">
                    {description}
                </Text>
            )}
        </div>
    );
}

/** Every authentication step uses the same large, full-width action. */
export function AuthButton({ size = 'lg', fullWidth = true, ...props }: ButtonProps) {
    return <Button {...props} size={size} fullWidth={fullWidth} />;
}
