import { ListBoxItem } from '@clowdy/components/List';
import { Select } from '@clowdy/components/Select';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import * as m from '@clowdy/i18n/messages';
import { observer } from 'mobx-react-lite';

import { browserPreference } from './browserPreference';

import type { LinkDestination } from '../../bridge/linkDestinations';

const DESTINATIONS: { id: LinkDestination; label: string }[] = [
    {
        id: 'clowdy',
        get label() {
            return m.desktop_connections_clowdy_browser();
        },
    },
    {
        id: 'system',
        get label() {
            return m.desktop_connections_system_browser();
        },
    },
];

const isDestination = (key: unknown): key is LinkDestination => DESTINATIONS.some(option => option.id === key);

function DestinationSelect({
    label,
    value,
    onChange,
}: {
    label: string;
    value: LinkDestination;
    onChange: (destination: LinkDestination) => void;
}) {
    return (
        <Select
            size="sm"
            aria-label={label}
            items={DESTINATIONS}
            selectedKey={value}
            onSelectionChange={(key: unknown) => {
                if (isDestination(key)) onChange(key);
            }}
        >
            {option => <ListBoxItem id={option.id} text={option.label} />}
        </Select>
    );
}

/** The two choices of where a link opens: the app's browser panel or the system browser, for web links and for local development links. */
export const BrowserLinksSettings = observer(function BrowserLinksSettings() {
    return (
        <SettingsLayout.Section title={m.desktop_connections_links()} searchId="browser.links">
            <SettingsLayout.Card divided>
                <SettingsLayout.Row
                    searchId="browser.web-links"
                    title={m.desktop_connections_web_links()}
                    description={m.desktop_connections_where_links_to_websites_in_chats_and_terminals_open()}
                >
                    <DestinationSelect
                        label={m.desktop_connections_web_links()}
                        value={browserPreference.web}
                        onChange={destination => browserPreference.setWeb(destination)}
                    />
                </SettingsLayout.Row>
                <SettingsLayout.Row
                    searchId="browser.local-links"
                    title={m.desktop_connections_local_development_links()}
                    description={m.desktop_connections_where_links_to_localhost_and_other_servers_on_this_computer_open()}
                >
                    <DestinationSelect
                        label={m.desktop_connections_local_development_links()}
                        value={browserPreference.local}
                        onChange={destination => browserPreference.setLocal(destination)}
                    />
                </SettingsLayout.Row>
            </SettingsLayout.Card>
        </SettingsLayout.Section>
    );
});
