import { FormField } from '@clowdy/components/FormField';

import styles from './ProfileSettings.module.css';

import type { ReactNode } from 'react';

/** The SettingsField pattern from Reforma: a label and description beside a right-aligned control. */
export function Field({ label, description, children }: { label: string; description?: string; children: ReactNode }) {
    return (
        <FormField className={styles.field} size="md">
            <FormField.Label>{label}</FormField.Label>
            <div className={styles.fieldControl}>{children}</div>
            {description && <FormField.Description>{description}</FormField.Description>}
        </FormField>
    );
}
