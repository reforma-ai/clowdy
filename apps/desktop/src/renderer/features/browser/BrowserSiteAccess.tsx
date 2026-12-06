import { ListBoxItem } from '@clowdy/components/List';
import { Select } from '@clowdy/components/Select';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { toast } from '@clowdy/components/Toast';
import { observer } from 'mobx-react-lite';

import { useRootStore } from '../../stores';

import type { BrowserSiteAccess as SiteAccess } from '@clowdy/protocol';

const SITE_ACCESS: { id: SiteAccess; label: string }[] = [
    { id: 'ask', label: 'Ask once per site' },
    { id: 'allow', label: 'Allow all sites' },
];

/** Settings > Browser > Agent access: when an agent needs the user's approval to use a site. The setting is the daemon's, read and written through `BrowserSettingsStore`. */
export const BrowserSiteAccess = observer(function BrowserSiteAccess() {
    const { browserSettings: store } = useRootStore();

    return (
        <SettingsLayout.Section title="Agent access">
            <SettingsLayout.Card>
                <SettingsLayout.Row title="Site access" description="Choose when agents need approval to use a site">
                    <Select
                        size="sm"
                        aria-label="Site access"
                        items={SITE_ACCESS}
                        selectedKey={store.settings?.siteAccess ?? null}
                        isDisabled={!store.ready}
                        onSelectionChange={(key: unknown) => {
                            const choice = SITE_ACCESS.find(option => option.id === key);
                            if (!choice) return;
                            void store.setSiteAccess(choice.id).then(confirmed => {
                                if (!confirmed) toast.error({ message: 'Could not confirm site access' });
                            });
                        }}
                    >
                        {option => <ListBoxItem id={option.id} text={option.label} />}
                    </Select>
                </SettingsLayout.Row>
            </SettingsLayout.Card>
        </SettingsLayout.Section>
    );
});
