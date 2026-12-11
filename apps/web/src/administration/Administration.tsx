import { Avatar } from '@clowdy/components/Avatar';
import { Button } from '@clowdy/components/Button';
import { Card } from '@clowdy/components/Card';
import { ContentColumn } from '@clowdy/components/ContentColumn';
import {
    ListBox,
    ListBoxHeader,
    ListBoxItem,
    ListBoxSection,
    Menu,
    MenuItem,
    MenuTrigger,
} from '@clowdy/components/List';
import { Popover } from '@clowdy/components/Popover';
import { Select } from '@clowdy/components/Select';
import { Text } from '@clowdy/components/Text';
import { More } from '@clowdy/icons/12';
import { Logout, Projects, Settings, Team, UserSettings } from '@clowdy/icons/16';
import { type ReactNode, useEffect, useRef, useState } from 'react';

import { AuthError, auth, type Session } from '../auth';
import styles from './Administration.module.css';
import { CreateOrganization } from './CreateOrganization';
import { People } from './People';
import { Policy } from './Policy';
import { SpacePage, Spaces } from './Spaces';

import type { BackendBrowserDirectory } from '@clowdy/protocol';

/** Query navigation is served at the web root, including direct links, without a server fallback route. */
export function adminRoute(organization?: string, page = 'overview', space?: string) {
    const query = new URLSearchParams();
    if (organization) query.set('organization', organization);
    query.set('page', page);
    if (space) query.set('space', space);
    return `/?${query}`;
}
export function Administration({
    session,
    account,
    onAccountChange,
    canCreateOrganization = false,
    initialPage,
    onSignOut,
    signOutPending = false,
}: {
    session: Session;
    onSignOut?: () => void;
    signOutPending?: boolean;
    canCreateOrganization?: boolean;
    initialPage?: string;
    /** The account page, given the account's name and a way to read the directory again. */
    account: (name: string, refresh: () => void) => ReactNode;
    onAccountChange: () => void;
}) {
    const initial = new URLSearchParams(window.location.search);
    const [organization, setOrganization] = useState(initial.get('organization') ?? '');
    const [spaceId, setSpaceId] = useState(initial.get('space') ?? '');
    const [page, setPage] = useState(initialPage ?? initial.get('page') ?? 'overview');
    const [data, setData] = useState<BackendBrowserDirectory>();
    const [error, setError] = useState('');
    const [revision, setRevision] = useState(0);
    const epoch = useRef(0);
    const reload = () => setRevision(value => value + 1);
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
                setError('Couldn’t load your Organizations');
                if (cause instanceof AuthError && cause.status === 401) onAccountChange();
            });
        const timer = window.setTimeout(reload, 30000);
        return () => {
            ++epoch.current;
            window.clearTimeout(timer);
        };
    }, [revision, session.userId, onAccountChange]);
    // An address without an Organization (the page signed in on, reached again with Back) shows the first one.
    const org = data?.organizations.find(item => item.id === organization) ?? data?.organizations[0];
    const admin = org?.role === 'admin';
    function navigate(nextOrg: string, nextPage: string, nextSpace = '') {
        setSpaceId(nextSpace);
        setOrganization(nextOrg);
        setPage(nextPage);
        window.history.pushState(null, '', adminRoute(nextOrg, nextPage, nextSpace));
    }
    useEffect(() => {
        const pop = () => {
            const query = new URLSearchParams(window.location.search);
            setOrganization(query.get('organization') ?? '');
            setPage(query.get('page') ?? 'overview');
            setSpaceId(query.get('space') ?? '');
        };
        window.addEventListener('popstate', pop);
        return () => window.removeEventListener('popstate', pop);
    }, []);
    const items = [
        { id: 'overview', name: 'Spaces', icon: <Projects /> },
        ...(admin ? [{ id: 'people', name: 'People', icon: <Team /> }] : []),
        { id: 'policy', name: 'Policy', icon: <Settings /> },
        { id: 'account', name: 'Your account', icon: <UserSettings /> },
    ];
    // A Space's page is one of the Organization's Spaces: the sidebar keeps Spaces selected.
    const active = page === 'space' ? 'space' : items.some(item => item.id === page) ? page : 'overview';
    const space =
        active === 'space' && org
            ? data?.spaces.find(item => item.id === spaceId && item.teamId === org.id)
            : undefined;
    const title =
        active === 'space' ? (space?.name ?? 'Space') : (items.find(item => item.id === active)?.name ?? 'Spaces');
    // On a Space's page, Spaces is already the chosen page: choosing it again goes back to the list.
    const pageKey = active === 'space' ? 'overview' : active;
    const back = (id: string) =>
        active === 'space' && id === 'overview' ? () => navigate(org?.id ?? '', id) : undefined;
    return (
        <div className={styles.shell}>
            <aside className={styles.sidebar}>
                <div className={styles.inset}>
                    <Text variant="heading-4">Clowdy</Text>
                    <Text variant="xs" color="secondary">
                        Administration
                    </Text>
                    <Text variant="sm" color="secondary" className={styles.origin}>
                        {window.location.host}
                    </Text>
                </div>
                {data && (
                    <>
                        {data.organizations.length > 0 && (
                            <Select
                                aria-label="Organization"
                                className={styles.organization}
                                selectedKey={org?.id ?? null}
                                onSelectionChange={(key: unknown) => navigate(String(key), 'overview')}
                                items={data.organizations}
                            >
                                {item => (
                                    <ListBoxItem id={item.id} textValue={item.name}>
                                        {item.name}
                                    </ListBoxItem>
                                )}
                            </Select>
                        )}
                        {/* A narrow page has no room for the list: the same pages are a menu beside the Organization. */}
                        <Select
                            aria-label="Page"
                            className={styles.pages}
                            selectedKey={pageKey}
                            onSelectionChange={(key: unknown) => navigate(org?.id ?? '', String(key))}
                            items={items}
                        >
                            {item => (
                                <ListBoxItem id={item.id} textValue={item.name} onPress={back(item.id)}>
                                    {item.name}
                                </ListBoxItem>
                            )}
                        </Select>
                        <ListBox
                            aria-label="Administration"
                            className={styles.navigation}
                            size="md"
                            selectionMode="single"
                            selectedKeys={[pageKey]}
                            disallowEmptySelection
                        >
                            <ListBoxSection>
                                <ListBoxHeader>{org?.name ?? 'Administration'}</ListBoxHeader>
                                {items.map(item => (
                                    <ListBoxItem
                                        key={item.id}
                                        id={item.id}
                                        textValue={item.name}
                                        icon={item.icon}
                                        onPress={() => navigate(org?.id ?? '', item.id)}
                                    >
                                        {item.name}
                                    </ListBoxItem>
                                ))}
                            </ListBoxSection>
                        </ListBox>
                        <div className={styles.identity}>
                            <Card direction="row" align="center" justify="between" gap="sm" fullWidth>
                                <Avatar
                                    title={data.account.name}
                                    description={org ? (admin ? 'Administrator' : 'Member') : 'Personal account'}
                                    fallback={data.account.name.trim().slice(0, 1).toUpperCase()}
                                />
                                <MenuTrigger>
                                    <Button size="sm" variant="transparent" iconOnly aria-label="Account menu">
                                        <More />
                                    </Button>
                                    <Popover placement="top" width={228}>
                                        <Menu aria-label="Account menu" size="md">
                                            <MenuItem
                                                icon={<UserSettings />}
                                                text="Your account"
                                                onAction={() => navigate(org?.id ?? '', 'account')}
                                            />
                                            <MenuItem
                                                icon={<Logout />}
                                                text="Sign out"
                                                isDanger
                                                isDisabled={signOutPending || !onSignOut}
                                                onAction={() => {
                                                    navigate(org?.id ?? '', 'account');
                                                    onSignOut?.();
                                                }}
                                            />
                                        </Menu>
                                    </Popover>
                                </MenuTrigger>
                            </Card>
                        </div>
                    </>
                )}
            </aside>
            <main className={styles.content}>
                <ContentColumn className={styles.column}>
                    {!data ? (
                        error ? (
                            <div className={styles.state}>
                                <Text role="alert" color="danger">
                                    {error}
                                </Text>
                                <div>
                                    <Button variant="bordered" size="sm" onPress={reload}>
                                        Try again
                                    </Button>
                                </div>
                            </div>
                        ) : (
                            <Text role="status" color="secondary">
                                Loading your Organizations…
                            </Text>
                        )
                    ) : (
                        <>
                            <header className={styles.heading}>
                                <div className={styles.title}>
                                    {active !== 'account' && org && (
                                        <Text variant="sm" color="secondary">
                                            {org.name}
                                        </Text>
                                    )}
                                    <Text as="h1" variant="heading-1">
                                        {active === 'account' ? 'Your account' : org ? title : 'No organizations yet'}
                                    </Text>
                                </div>
                                <Button variant="bordered" size="sm" onPress={reload}>
                                    Refresh
                                </Button>
                            </header>
                            {canCreateOrganization && (active === 'account' || !org) && (
                                <CreateOrganization session={session} created={reload} />
                            )}
                            {active === 'account' ? (
                                account(data.account.name, reload)
                            ) : !org ? (
                                <div className={styles.empty}>
                                    <Projects />
                                    <Text variant="heading-4">Your team starts here</Text>
                                    <Text color="secondary">
                                        Ask an organization administrator for an invitation to join your team
                                    </Text>
                                    <div>
                                        <Button variant="bordered" size="sm" onPress={() => navigate('', 'account')}>
                                            Your account
                                        </Button>
                                    </div>
                                </div>
                            ) : (
                                <>
                                    {active === 'overview' && (
                                        <Spaces
                                            key={org.id}
                                            teamId={org.id}
                                            spaces={data.spaces}
                                            admin={admin}
                                            session={session}
                                            open={id => navigate(org.id, 'space', id)}
                                            refresh={reload}
                                        />
                                    )}
                                    {active === 'space' &&
                                        (space ? (
                                            <SpacePage
                                                key={`${space.id}:${space.name}:${space.archivedAt}`}
                                                space={space}
                                                admin={admin}
                                                session={session}
                                                refresh={reload}
                                            />
                                        ) : (
                                            <Text role="alert" color="danger">
                                                This Space isn’t in {org.name}, or you no longer have access to it
                                            </Text>
                                        ))}
                                    {active === 'people' && admin && (
                                        <People
                                            key={org.id}
                                            teamId={org.id}
                                            spaces={data.spaces.filter(item => item.teamId === org.id)}
                                            session={session}
                                            unavailable={reload}
                                        />
                                    )}
                                    {active === 'policy' && (
                                        <Policy
                                            key={org.id}
                                            teamId={org.id}
                                            admin={admin}
                                            session={session}
                                            unavailable={reload}
                                        />
                                    )}
                                </>
                            )}
                        </>
                    )}
                </ContentColumn>
            </main>
        </div>
    );
}
