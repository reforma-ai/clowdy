import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import * as m from '@clowdy/i18n/messages';
import { ArrowUpRight } from '@clowdy/icons/14';
import { observer } from 'mobx-react-lite';

import { backends } from './backendsStore';
import { ManageAdministration } from './ManageAdministration';

import type { SharedSpace } from './sharedSpaceDirectory';

/** The bridge that opens the web administration of a Space, when its backend has one: a remote one that is connected, not over SSH. */
function administrationBridge({ connection }: SharedSpace) {
    const current = backends.connectionOf(connection.id);

    return current &&
        backends.connected.includes(current) &&
        current.backendId === connection.backendId &&
        current.user?.id === connection.user?.id &&
        !current.ssh
        ? backends.bridge
        : undefined;
}

/** The link to the web administration of a Space, as a row of a card that has others. Nothing for a backend without one. */
export const AdministrationRow = observer(function AdministrationRow({ choice }: { choice: SharedSpace }) {
    const bridge = administrationBridge(choice);

    return bridge ? (
        <SettingsLayout.Row
            title={m.desktop_connections_web_administration()}
            description={m.desktop_connections_opens_v0_in_your_browser({ v0: choice.connection.name })}
        >
            <ManageAdministration
                bridge={bridge}
                connectionId={choice.connection.id}
                scope={{ organizationId: choice.space.teamId, spaceId: choice.space.id }}
                label={m.desktop_connections_manage_space()}
                iconRight={<ArrowUpRight aria-hidden="true" />}
            />
        </SettingsLayout.Row>
    ) : null;
});

/** The same link in a card of its own. */
export const SharedPreferences = observer(function SharedPreferences({ choice }: { choice: SharedSpace }) {
    return administrationBridge(choice) ? (
        <SettingsLayout.Card>
            <AdministrationRow choice={choice} />
        </SettingsLayout.Card>
    ) : null;
});
