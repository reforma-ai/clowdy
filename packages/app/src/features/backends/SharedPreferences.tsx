import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import * as m from '@clowdy/i18n/messages';
import { ArrowUpRight } from '@clowdy/icons/14';
import { observer } from 'mobx-react-lite';

import { backends } from './backendsStore';
import { ManageAdministration } from './ManageAdministration';

import type { SharedSpace } from './sharedSpaceDirectory';

/** Shows the browser administration link for a Space hosted on a non-SSH remote backend. */
export const SharedPreferences = observer(function SharedPreferences({ choice }: { choice: SharedSpace }) {
    const current = backends.connectionOf(choice.connection.id);
    if (
        !backends.bridge ||
        !current ||
        !backends.connected.includes(current) ||
        current.backendId !== choice.connection.backendId ||
        current.user?.id !== choice.connection.user?.id ||
        current.kind === 'local' ||
        current.ssh
    )
        return null;

    return (
        <SettingsLayout.Card>
            <SettingsLayout.Row
                title={m.desktop_connections_web_administration()}
                description={m.desktop_connections_opens_v0_in_your_browser({ v0: choice.connection.name })}
            >
                <ManageAdministration
                    bridge={backends.bridge}
                    connectionId={choice.connection.id}
                    scope={{ organizationId: choice.space.teamId, spaceId: choice.space.id }}
                    label={m.desktop_connections_manage_space()}
                    iconRight={<ArrowUpRight aria-hidden="true" />}
                />
            </SettingsLayout.Row>
        </SettingsLayout.Card>
    );
});
