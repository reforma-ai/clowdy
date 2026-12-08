import { FormField } from '@clowdy/components/FormField';
import { Input, type InputProps } from '@clowdy/components/Input';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Text } from '@clowdy/components/Text';

import styles from './AuthCard.module.css';

import type { ReactNode } from 'react';

export { styles as authStyles };

/** The one card of the pages shown before the administration: sign-in, account setup, invitations and desktop consent. */
export function AuthCard({ title, children }: { title: string; children: ReactNode }) {
    return (
        <main className={styles.page}>
            <SettingsLayout.Card className={styles.card}>
                <div className={styles.body}>
                    <header className={styles.header}>
                        <Text as="h1" variant="heading-4">
                            {title}
                        </Text>
                        <Text variant="sm" color="secondary">
                            {window.location.host}
                        </Text>
                    </header>
                    {children}
                </div>
            </SettingsLayout.Card>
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
