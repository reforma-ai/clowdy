import { ListBoxItem } from '@clowdy/components/List';
import { Select } from '@clowdy/components/Select';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { observer } from 'mobx-react-lite';

import { browserPreference } from './browserPreference';

import type { LinkDestination } from '../../../shared/linkDestinations';

const DESTINATIONS: { id: LinkDestination; label: string }[] = [
    { id: 'clowdy', label: 'Clowdy browser' },
    { id: 'system', label: 'System browser' },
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
        <SettingsLayout.Section title="Links">
            <SettingsLayout.Card divided>
                <SettingsLayout.Row title="Web links" description="Where links to websites in chats and terminals open">
                    <DestinationSelect
                        label="Web links"
                        value={browserPreference.web}
                        onChange={destination => browserPreference.setWeb(destination)}
                    />
                </SettingsLayout.Row>
                <SettingsLayout.Row
                    title="Local development links"
                    description="Where links to localhost and other servers on this computer open"
                >
                    <DestinationSelect
                        label="Local development links"
                        value={browserPreference.local}
                        onChange={destination => browserPreference.setLocal(destination)}
                    />
                </SettingsLayout.Row>
            </SettingsLayout.Card>
        </SettingsLayout.Section>
    );
});
