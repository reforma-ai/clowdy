import { Button } from '@clowdy/components/Button';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { Projects } from '@clowdy/icons/16';
import { useOutletContext } from 'react-router-dom';

import styles from './Administration.module.css';
import { People } from './People';
import { Policy } from './Policy';
import { SpacePage, Spaces } from './Spaces';

import type { BackendBrowserDirectory } from '@clowdy/protocol';
import type { Session } from '../auth';

type Context = {
    data: BackendBrowserDirectory;
    org?: BackendBrowserDirectory['organizations'][number];
    space?: BackendBrowserDirectory['spaces'][number];
    admin: boolean;
    headerAction: HTMLDivElement | null;
    session: Session;
    openSettings: () => void;
    reload: () => void;
    navigate: (org: string, page: string, space?: string) => void;
};
export function OrganizationsPage() {
    const { openSettings } = useOutletContext<Context>();
    return (
        <div className={styles.empty}>
            <Projects />
            <Text variant="heading-4">{m.web_your_team_starts_here()}</Text>
            <Text color="secondary">
                {m.web_ask_an_organization_administrator_for_an_invitation_to_join_your_team()}
            </Text>
            <Button onPress={openSettings}>{m.web_profile_settings()}</Button>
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
            open={id => navigate(org.shortId, 'space', id)}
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
        <Text role="alert">{m.web_this_space_isn_t_in_this_organization_or_you_no_longer_have_access_to_it()}</Text>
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
        <Text role="alert">{m.web_only_organization_administrators_can_manage_people()}</Text>
    );
}
export function PolicyPage() {
    const { org, admin, session, reload } = useOutletContext<Context>();
    return org ? <Policy key={org.id} teamId={org.id} admin={admin} session={session} unavailable={reload} /> : null;
}
