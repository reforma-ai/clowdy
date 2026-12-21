import '@clowdy/styles/auth-layout';

import { Button, type ButtonProps } from '@clowdy/components/Button';
import { Input, type InputProps } from '@clowdy/components/Input';
import { Text } from '@clowdy/components/Text';

import styles from './AuthCard.module.css';
import { AuthPresentation } from './AuthPresentation';

import type { ReactNode } from 'react';

export { styles as authStyles };

/** The shared authentication shell for sign-in, account setup, invitations and desktop consent. */
export function AuthCard({
    title,
    caption,
    children,
    resumeDesktopPresentation,
}: {
    title: string;
    caption?: ReactNode;
    children?: ReactNode;
    resumeDesktopPresentation?: boolean;
}) {
    return (
        <main className={`auth-page ${styles.page}`}>
            <div className="auth-column">
                <div className="auth-brand">
                    <span className="auth-brand-icon" aria-hidden="true" />
                    <Text variant="heading-3">Clowdy</Text>
                </div>
                <div className="auth-body" key={title}>
                    <header>
                        <h1 className="auth-heading">{title}</h1>
                        {caption && <div className="auth-caption">{caption}</div>}
                    </header>
                    {children}
                </div>
            </div>
            <div className="auth-presentation" aria-hidden="true">
                <AuthPresentation resumeDesktop={resumeDesktopPresentation} />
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
