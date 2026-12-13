import { Button } from '@clowdy/components/Button';
import { Input } from '@clowdy/components/Input';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { useRef, useState } from 'react';

import { AuthError, auth, type Session } from '../auth';
import styles from './Administration.module.css';

import type { BackendBrowserOrganization } from '@clowdy/protocol';

export function CreateOrganization({ session, created }: { session: Session; created: (id: string) => void }) {
    const [name, setName] = useState('');
    const [error, setError] = useState('');
    const [pending, setPending] = useState(false);
    const busy = useRef(false);
    return (
        <form
            className={`${styles.form} ${styles.createOrganization}`}
            onSubmit={event => {
                event.preventDefault();
                if (busy.current) return;
                busy.current = true;
                setPending(true);
                setError('');
                void auth<BackendBrowserOrganization>('organizations', { name }, session.csrf)
                    .then(result => {
                        setName('');
                        created(result.shortId);
                    })
                    .catch(cause =>
                        setError(cause instanceof AuthError ? cause.message : m.web_couldn_t_create_the_organization())
                    )
                    .finally(() => {
                        busy.current = false;
                        setPending(false);
                    });
            }}
        >
            {error && (
                <Text role="alert" color="danger">
                    {error}
                </Text>
            )}
            <Input
                type="text"
                aria-label={m.web_organization_name()}
                placeholder={m.web_organization_name()}
                className={styles.compactField}
                value={name}
                onChange={setName}
                isRequired
                maxLength={200}
                isDisabled={pending}
            />
            <Button type="submit" color="primary" isPending={pending}>
                {m.web_create_organization()}
            </Button>
        </form>
    );
}
