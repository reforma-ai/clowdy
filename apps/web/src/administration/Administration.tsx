import { Avatar } from '@clowdy/components/Avatar';
import { Button } from '@clowdy/components/Button';
import { Card } from '@clowdy/components/Card';
import { ContentColumn } from '@clowdy/components/ContentColumn';
import { ListBox, ListBoxItem, ListBoxSection, Menu, MenuItem, MenuTrigger } from '@clowdy/components/List';
import { Dialog } from '@clowdy/components/Modal';
import { Popover } from '@clowdy/components/Popover';
import { Select } from '@clowdy/components/Select';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { ChevronDown } from '@clowdy/icons/10';
import { Plus } from '@clowdy/icons/14';
import { Projects, Settings, Team } from '@clowdy/icons/16';
import { useEffect, useRef, useState } from 'react';
import { Navigate, Outlet, useLocation, useNavigate, useParams } from 'react-router-dom';

import { AuthError, auth, type Session } from '../auth';
import { ProfileSettingsModal, type ProfileSettingsProps } from '../profileSettings/ProfileSettings';
import styles from './Administration.module.css';
import { CreateOrganization } from './CreateOrganization';
import { UserAvatar } from './UserAvatar';

import type { BackendBrowserDirectory } from '@clowdy/protocol';

export function adminRoute(organization?: string, page = 'overview', space?: string) {
    if (page === 'account') return '/account';
    if (!organization) return '/organizations';
    const base = `/o/${encodeURIComponent(organization)}`;
    if (page === 'space' && space) return `${base}/spaces/${encodeURIComponent(space)}`;
    return `${base}/${page === 'people' || page === 'policy' ? page : 'spaces'}`;
}
export function Administration({
    session,
    settings,
    onAccountChange,
    canCreateOrganization = false,
}: {
    session: Session;
    canCreateOrganization?: boolean;
    settings: Pick<
        ProfileSettingsProps,
        'providers' | 'emailVerification' | 'passwordRecovery' | 'onSignedOut' | 'feedback'
    >;
    onAccountChange: () => void;
}) {
    const { organizationShortId: organization = '', spaceId = '' } = useParams();
    const location = useLocation();
    const routerNavigate = useNavigate();
    const page = spaceId
        ? 'space'
        : location.pathname.endsWith('/people')
          ? 'people'
          : location.pathname.endsWith('/policy')
            ? 'policy'
            : 'overview';
    const [data, setData] = useState<BackendBrowserDirectory>();
    const [headerAction, setHeaderAction] = useState<HTMLDivElement | null>(null);
    const [error, setError] = useState('');
    const [creating, setCreating] = useState(false);
    const [settingsSection, setSettingsSection] = useState<'profile' | 'security' | null>(null);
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
            })
            .catch(cause => {
                if (generation !== epoch.current) return;
                setError(m.web_couldn_t_load_your_organizations());
                if (cause instanceof AuthError && cause.status === 401) onAccountChange();
            });
        const timer = window.setTimeout(reload, 30000);
        return () => {
            ++epoch.current;
            window.clearTimeout(timer);
        };
    }, [revision, session.userId, onAccountChange]);
    // An address without an Organization (the page signed in on, reached again with Back) shows the first one.
    const org =
        data?.organizations.find(item => /^[a-z0-9]{6}$/.test(organization) && item.shortId === organization) ??
        (!organization ? data?.organizations[0] : undefined);
    const admin = org?.role === 'admin';
    // Keep old account links (including email and provider return links) as modal entry points.
    useEffect(() => {
        if (!data || location.pathname !== '/account') return;
        setSettingsSection('security');
        void routerNavigate(adminRoute(org?.shortId), { replace: true });
    }, [data, location.pathname, org?.shortId, routerNavigate]);
    function navigate(nextOrg: string, nextPage: string, nextSpace = '') {
        void routerNavigate(adminRoute(nextOrg, nextPage, nextSpace));
    }
    const items = [
        ...(org ? [{ id: 'overview', name: 'Spaces', icon: <Projects /> }] : []),
        ...(admin ? [{ id: 'people', name: m.web_people(), icon: <Team /> }] : []),
        ...(org ? [{ id: 'policy', name: m.web_policy(), icon: <Settings /> }] : []),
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
        active === 'space' && id === 'overview' ? () => navigate(org?.shortId ?? '', id) : undefined;
    if (data && organization && !org)
        return <Text role="alert">{m.web_you_no_longer_have_access_to_this_organization()}</Text>;
    if (data && location.pathname === '/organizations' && org) return <Navigate to={adminRoute(org.shortId)} replace />;
    return (
        <div className={styles.shell}>
            <aside className={styles.sidebar}>
                {data && (
                    <>
                        <MenuTrigger>
                            <Button
                                aria-label={org ? m.web_organization_label({ name: org.name }) : 'Organizations'}
                                isDisabled={!org && !canCreateOrganization}
                                variant="transparent"
                                className={styles.organization}
                                contentClassName={styles.organizationContent}
                            >
                                <Card direction="row" align="center" justify="between" gap="sm" fullWidth hoverable>
                                    <Avatar
                                        color="primary"
                                        title={org?.name ?? 'Organizations'}
                                        fallback={org?.name.trim().slice(0, 1).toUpperCase() ?? <Projects />}
                                    />
                                    <ChevronDown />
                                </Card>
                            </Button>
                            <Popover placement="bottom start" width="trigger">
                                <Menu aria-label="Organizations" size="md">
                                    {data.organizations.map(item => (
                                        <MenuItem
                                            key={item.id}
                                            id={item.id}
                                            text={item.name}
                                            endAffix={
                                                item.id === org?.id ? (
                                                    <Text color="secondary" variant="xs">
                                                        {m.web_current()}
                                                    </Text>
                                                ) : undefined
                                            }
                                            icon={
                                                <Avatar
                                                    size="xxs"
                                                    color="primary"
                                                    fallback={item.name.trim().slice(0, 1).toUpperCase()}
                                                />
                                            }
                                            href={adminRoute(item.shortId)}
                                        />
                                    ))}
                                    {canCreateOrganization && (
                                        <MenuItem
                                            id="create"
                                            text={m.web_create_organization()}
                                            icon={<Plus />}
                                            onAction={() => setCreating(true)}
                                        />
                                    )}
                                </Menu>
                            </Popover>
                        </MenuTrigger>
                        {/* A narrow page has no room for the list: the same pages are a menu beside the Organization. */}
                        {items.length > 0 && (
                            <Select
                                aria-label={m.web_page()}
                                className={styles.pages}
                                selectedKey={pageKey}
                                onSelectionChange={(key: unknown) => navigate(org?.shortId ?? '', String(key))}
                                items={items}
                            >
                                {item => (
                                    <ListBoxItem id={item.id} textValue={item.name} onPress={back(item.id)}>
                                        {item.name}
                                    </ListBoxItem>
                                )}
                            </Select>
                        )}
                        {items.length > 0 && (
                            <ListBox
                                aria-label={m.web_administration()}
                                className={styles.navigation}
                                size="md"
                                selectionMode="single"
                                selectedKeys={[pageKey]}
                                disallowEmptySelection
                            >
                                <ListBoxSection>
                                    {items.map(item => (
                                        <ListBoxItem
                                            key={item.id}
                                            id={item.id}
                                            textValue={item.name}
                                            icon={item.icon}
                                            href={adminRoute(org?.shortId, item.id)}
                                        >
                                            {item.name}
                                        </ListBoxItem>
                                    ))}
                                </ListBoxSection>
                            </ListBox>
                        )}
                        <div className={styles.identity}>
                            <Card direction="row" align="center" justify="between" gap="sm" fullWidth>
                                <UserAvatar
                                    userId={data.account.id}
                                    avatar={data.account.avatar}
                                    title={
                                        data.account.email && data.account.name === data.account.email.split('@')[0]
                                            ? data.account.email
                                            : data.account.name
                                    }
                                    description={
                                        data.account.email && data.account.name !== data.account.email.split('@')[0]
                                            ? data.account.email
                                            : undefined
                                    }
                                />
                                <Button
                                    size="sm"
                                    variant="transparent"
                                    iconOnly
                                    tooltip={m.web_profile_settings()}
                                    aria-label={m.web_profile_settings()}
                                    onPress={() => setSettingsSection('profile')}
                                >
                                    <Settings />
                                </Button>
                            </Card>
                        </div>
                    </>
                )}
            </aside>
            {canCreateOrganization && (
                <Dialog title={m.web_create_organization()} width={400} isOpen={creating} onOpenChange={setCreating}>
                    <CreateOrganization
                        session={session}
                        created={id => {
                            setCreating(false);
                            reload();
                            navigate(id, 'overview');
                        }}
                    />
                </Dialog>
            )}
            <ProfileSettingsModal
                {...settings}
                session={session}
                initialSection={settingsSection ?? 'profile'}
                isOpen={settingsSection !== null}
                onOpenChange={open => {
                    if (!open) setSettingsSection(null);
                }}
                onProfileChange={profile => {
                    setData(
                        current =>
                            current && {
                                ...current,
                                account: {
                                    ...current.account,
                                    name: profile.name,
                                    email: profile.email,
                                    avatar: profile.avatar,
                                },
                            }
                    );
                }}
                onRefreshAccess={reload}
            />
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
                                        {m.web_try_again()}
                                    </Button>
                                </div>
                            </div>
                        ) : (
                            <Text role="status" color="secondary">
                                {m.web_loading_your_organizations()}
                            </Text>
                        )
                    ) : (
                        <>
                            <header className={styles.heading}>
                                <div className={styles.title}>
                                    <Text as="h1" variant="heading-1">
                                        {org ? title : m.web_no_organizations_yet()}
                                    </Text>
                                </div>
                                <div className={styles.actions}>
                                    <Button variant="bordered" size="md" onPress={reload}>
                                        {m.web_refresh()}
                                    </Button>
                                    {active === 'people' && admin && <div ref={setHeaderAction} />}
                                </div>
                            </header>
                            <Outlet
                                context={{
                                    data,
                                    org,
                                    admin,
                                    session,
                                    openSettings: () => setSettingsSection('profile'),
                                    reload,
                                    navigate,
                                    active,
                                    space,
                                    headerAction,
                                }}
                            />
                        </>
                    )}
                </ContentColumn>
            </main>
        </div>
    );
}
