import { FormField } from '@clowdy/components/FormField';
import { Input, type InputProps } from '@clowdy/components/Input';
import { Text } from '@clowdy/components/Text';

import styles from './AuthCard.module.css';

import type { ReactNode } from 'react';

export { styles as authStyles };

/** The shared authentication shell for sign-in, account setup, invitations and desktop consent. */
export function AuthCard({ title, children }: { title: string; children: ReactNode }) {
    return (
        <main className={styles.page}>
            <div className={styles.card}>
                <div className={styles.brand}>
                    <span className={styles.brandIcon} aria-hidden="true" />
                    <Text variant="heading-3">Clowdy</Text>
                </div>
                <div className={styles.body}>
                    <header className={styles.header}>
                        <Text as="h1" variant="heading-1">
                            {title}
                        </Text>
                        <Text variant="sm" color="secondary">
                            {window.location.host}
                        </Text>
                    </header>
                    {children}
                </div>
            </div>
            <div className={styles.presentation} aria-hidden="true">
                <div className={styles.presentationContent}>
                    <span className={styles.presentationIcon} />
                    <Text variant="heading-1">A workspace for you and your agents</Text>
                    <Text variant="lg" color="secondary">
                        Work on projects, delegate tasks and collaborate with your team
                    </Text>
                </div>
            </div>
        </main>
    );
}

/** A text field with its label above it and an optional line of help. The label also names the field for tests and assistive technology. */
export function AuthField({ label, description, ...input }: { label: string; description?: string } & InputProps) {
    return (
        <FormField layout="vertical">
            <FormField.Label>{label}</FormField.Label>
            {description && <FormField.Description>{description}</FormField.Description>}
            <Input {...input} aria-label={label} />
        </FormField>
    );
}
