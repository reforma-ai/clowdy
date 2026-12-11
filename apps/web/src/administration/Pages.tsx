import { Button } from '@clowdy/components/Button';
import { Text } from '@clowdy/components/Text';
import { Projects } from '@clowdy/icons/16';
import { useOutletContext } from 'react-router-dom';

import styles from './Administration.module.css';
import { People } from './People';
import { Policy } from './Policy';
import { SpacePage, Spaces } from './Spaces';

import type { BackendBrowserDirectory } from '@clowdy/protocol';
import type { ReactNode } from 'react';
import type { Session } from '../auth';

type Context = {
    data: BackendBrowserDirectory;
    org?: BackendBrowserDirectory['organizations'][number];
    space?: BackendBrowserDirectory['spaces'][number];
    admin: boolean;
    headerAction: HTMLDivElement | null;
    session: Session;
    account: (name: string, refresh: () => void) => ReactNode;
    reload: () => void;
    navigate: (org: string, page: string, space?: string) => void;
};
export function AccountPage() {
    const { data, account, reload } = useOutletContext<Context>();
    return account(data.account.name, reload);
}
export function OrganizationsPage() {
    const { navigate } = useOutletContext<Context>();
    return (
        <div className={styles.empty}>
            <Projects />
            <Text variant="heading-4">Your team starts here</Text>
            <Text color="secondary">Ask an organization administrator for an invitation to join your team</Text>
            <Button onPress={() => navigate('', 'account')}>Your account</Button>
        </div>
    );
}
export function SpacesPage() {
    const { data, org, admin, session, reload, navigate } = useOutletContext<Context>();
    return org ? (
        <Spaces
            key={org.id}
            teamId={org.id}
            spaces={data.spaces}
            admin={admin}
            session={session}
            open={id => navigate(org.id, 'space', id)}
            refresh={reload}
        />
    ) : null;
}
export function SpaceDetailPage() {
    const { space, admin, session, reload } = useOutletContext<Context>();
    return space ? (
        <SpacePage
            key={`${space.id}:${space.name}:${space.archivedAt}`}
            space={space}
            admin={admin}
            session={session}
            refresh={reload}
        />
    ) : (
        <Text role="alert">This Space isn’t in this Organization, or you no longer have access to it</Text>
    );
}
export function PeoplePage() {
    const { data, org, admin, session, reload, headerAction } = useOutletContext<Context>();
    return org && admin ? (
        <People
            key={org.id}
            teamId={org.id}
            spaces={data.spaces.filter(item => item.teamId === org.id)}
            session={session}
            unavailable={reload}
            headerAction={headerAction}
        />
    ) : (
        <Text role="alert">Only organization administrators can manage people</Text>
    );
}
export function PolicyPage() {
    const { org, admin, session, reload } = useOutletContext<Context>();
    return org ? <Policy key={org.id} teamId={org.id} admin={admin} session={session} unavailable={reload} /> : null;
}
