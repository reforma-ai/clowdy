import { Button } from '@clowdy/components/Button';
import { Text } from '@clowdy/components/Text';
import { useRef, useState } from 'react';

import { AuthField } from '../AuthCard';
import { AuthError, auth, type Session } from '../auth';
import styles from './Administration.module.css';

export function CreateOrganization({ session, created }: { session: Session; created: () => void }) {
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
                void auth('organizations', { name }, session.csrf)
                    .then(() => {
                        setName('');
                        created();
                    })
                    .catch(cause =>
                        setError(cause instanceof AuthError ? cause.message : 'Couldn’t create the Organization')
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
            <AuthField
                type="text"
                label="Organization name"
                value={name}
                onChange={setName}
                isRequired
                maxLength={200}
                isDisabled={pending}
            />
            <Button type="submit" color="primary" isPending={pending}>
                Create an organization
            </Button>
        </form>
    );
}
