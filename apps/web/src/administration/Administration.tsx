import { Box } from '@clowdy/components/Box';
import { Button } from '@clowdy/components/Button';
import { GridList, GridListItem, ListBox, ListBoxItem } from '@clowdy/components/List';
import { Select } from '@clowdy/components/Select';
import { Text } from '@clowdy/components/Text';
import { type ReactNode, useEffect, useRef, useState } from 'react';

import { AuthError, auth, type Session } from '../auth';
import styles from './Administration.module.css';
import { People } from './People';
import { Policy } from './Policy';

import type { BackendBrowserDirectory } from '@clowdy/protocol';

/** Query navigation is served at the web root, including direct links, without a server fallback route. */
export function adminRoute(organization?: string, page = 'overview') {
    const query = new URLSearchParams();
    if (organization) query.set('organization', organization);
    query.set('page', page);
    return `/?${query}`;
}
export function Administration({
    session,
    account,
    onAccountChange,
}: {
    session: Session;
    account: ReactNode;
    onAccountChange: () => void;
}) {
    const initial = new URLSearchParams(window.location.search);
    const [organization, setOrganization] = useState(initial.get('organization') ?? '');
    const [page, setPage] = useState(initial.get('page') ?? 'overview');
    const [data, setData] = useState<BackendBrowserDirectory>();
    const [error, setError] = useState('');
    const [revision, setRevision] = useState(0);
    const epoch = useRef(0);
    useEffect(() => {
        const generation = ++epoch.current;
        setData(undefined);
        setError('');
        void auth<BackendBrowserDirectory>('directory')
            .then(result => {
                if (generation !== epoch.current) return;
                if (result.account.id !== session.userId) {
                    onAccountChange();
                    return;
                }
                setData(result);
                setOrganization(current =>
                    result.organizations.some(org => org.id === current) ? current : (result.organizations[0]?.id ?? '')
                );
            })
            .catch(cause => {
                if (generation !== epoch.current) return;
                setError('Organization access unavailable');
                if (cause instanceof AuthError && cause.status === 401) onAccountChange();
            });
        const timer = window.setTimeout(() => setRevision(value => value + 1), 30000);
        return () => {
            ++epoch.current;
            window.clearTimeout(timer);
        };
    }, [revision, session.userId, onAccountChange]);
    const org = data?.organizations.find(item => item.id === organization);
    const admin = org?.role === 'admin';
    function navigate(nextOrg: string, nextPage: string) {
        setOrganization(nextOrg);
        setPage(nextPage);
        window.history.pushState(null, '', adminRoute(nextOrg, nextPage));
    }
    useEffect(() => {
        const pop = () => {
            const query = new URLSearchParams(window.location.search);
            setOrganization(query.get('organization') ?? '');
            setPage(query.get('page') ?? 'overview');
        };
        window.addEventListener('popstate', pop);
        return () => window.removeEventListener('popstate', pop);
    }, []);
    const items = [
        { id: 'overview', name: 'Organization' },
        ...(admin ? [{ id: 'people', name: 'People' }] : []),
        { id: 'policy', name: 'Policy' },
        { id: 'account', name: 'Your account' },
    ];
    const active = items.some(item => item.id === page) ? page : 'overview';
    return (
        <div className={styles.shell}>
            <aside className={styles.sidebar}>
                <Box gap="xs">
                    <Text variant="heading-4">Clowdy</Text>
                    <Text color="secondary" variant="sm">
                        Backend administration
                    </Text>
                </Box>
                <Text variant="sm" color="secondary" className={styles.origin}>
                    {window.location.host}
                </Text>
                {data && (
                    <>
                        <Select
                            aria-label="Organization"
                            selectedKey={organization}
                            onSelectionChange={(key: unknown) => navigate(String(key), 'overview')}
                            items={data.organizations}
                            placeholder="No Organizations"
                        >
                            {item => (
                                <ListBoxItem id={item.id} textValue={item.name}>
                                    {item.name}
                                </ListBoxItem>
                            )}
                        </Select>
                        <ListBox
                            aria-label="Administration"
                            selectionMode="single"
                            selectedKeys={[active]}
                            onSelectionChange={keys => {
                                const key = [...keys][0];
                                if (key) navigate(organization, String(key));
                            }}
                        >
                            {items.map(item => (
                                <ListBoxItem key={item.id} id={item.id} textValue={item.name}>
                                    {item.name}
                                </ListBoxItem>
                            ))}
                        </ListBox>
                        <div className={styles.identity}>
                            <Text>{data.account.name}</Text>
                            <Text variant="sm" color="secondary">
                                {org?.role === 'admin' ? 'Organization admin' : 'Member'}
                            </Text>
                        </div>
                    </>
                )}
            </aside>
            <div className={styles.content}>
                {!data ? (
                    <Box gap="lg">
                        <Text role={error ? 'alert' : 'status'}>{error || 'Loading your Organizations…'}</Text>
                        {error && <Button onPress={() => setRevision(value => value + 1)}>Retry</Button>}
                    </Box>
                ) : active === 'account' ? (
                    account
                ) : !org ? (
                    <Box gap="md">
                        <Text variant="heading-2">No Organization access</Text>
                        <Text color="secondary">Ask an Organization administrator for an invitation</Text>
                        <Button onPress={() => navigate('', 'account')}>Your account</Button>
                    </Box>
                ) : (
                    <>
                        <header className={styles.heading}>
                            <Box gap="xs">
                                <Text variant="sm" color="secondary">
                                    {org.name}
                                </Text>
                                <Text as="h1" variant="heading-2">
                                    {items.find(item => item.id === active)?.name}
                                </Text>
                            </Box>
                            <Button variant="filling" onPress={() => setRevision(value => value + 1)}>
                                Refresh
                            </Button>
                        </header>
                        {active === 'overview' && (
                            <Box gap="xl">
                                <Text color="secondary">
                                    {admin
                                        ? 'Manage the people and shared policy of this Organization'
                                        : 'Your authorized Organization and Spaces'}
                                </Text>
                                <Text variant="heading-5">Spaces</Text>
                                <GridList
                                    aria-label="Authorized Spaces"
                                    renderEmptyState={() => 'No accessible Spaces'}
                                >
                                    {data.spaces
                                        .filter(space => space.teamId === org.id)
                                        .map(space => (
                                            <GridListItem
                                                key={space.id}
                                                id={space.id}
                                                textValue={space.name}
                                                text={space.name}
                                            />
                                        ))}
                                </GridList>
                                <Text color="secondary" variant="sm">
                                    Organizations are provisioned by the server administrator
                                </Text>
                            </Box>
                        )}
                        {active === 'people' && admin && (
                            <People
                                key={org.id}
                                teamId={org.id}
                                spaces={data.spaces.filter(space => space.teamId === org.id)}
                                session={session}
                                unavailable={() => setRevision(value => value + 1)}
                            />
                        )}
                        {active === 'policy' && (
                            <Policy
                                key={org.id}
                                teamId={org.id}
                                admin={admin}
                                session={session}
                                unavailable={() => setRevision(value => value + 1)}
                            />
                        )}
                    </>
                )}
            </div>
        </div>
    );
}
