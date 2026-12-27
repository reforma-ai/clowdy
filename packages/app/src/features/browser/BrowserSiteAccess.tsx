import { ListBoxItem } from '@clowdy/components/List';
import { Select } from '@clowdy/components/Select';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { observer } from 'mobx-react-lite';

import { useRootStore } from '../../stores';

import type { BrowserSiteAccess as SiteAccess } from '@clowdy/protocol';

const SITE_ACCESS: { id: SiteAccess; label: string }[] = [
    {
        id: 'ask',
        get label() {
            return m.desktop_connections_ask_once_per_site();
        },
    },
    {
        id: 'allow',
        get label() {
            return m.desktop_connections_allow_all_sites();
        },
    },
];

/** Settings > Browser > Agent access: when an agent needs the user's approval to use a site. The setting is the daemon's, read and written through `BrowserSettingsStore`. */
export const BrowserSiteAccess = observer(function BrowserSiteAccess() {
    const { browserSettings: store } = useRootStore();

    return (
        <SettingsLayout.Section title={m.desktop_connections_agent_access()} searchId="browser.site-access">
            <SettingsLayout.Card>
                <SettingsLayout.Row
                    title={m.desktop_connections_site_access()}
                    description={m.desktop_connections_choose_when_agents_need_approval_to_use_a_site()}
                >
                    <Select
                        size="sm"
                        aria-label={m.desktop_connections_site_access()}
                        items={SITE_ACCESS}
                        selectedKey={store.settings?.siteAccess ?? null}
                        isDisabled={!store.ready}
                        onSelectionChange={(key: unknown) => {
                            const choice = SITE_ACCESS.find(option => option.id === key);
                            if (!choice) return;
                            void store.setSiteAccess(choice.id).then(confirmed => {
                                if (!confirmed)
                                    toast.error({ message: m.desktop_connections_could_not_confirm_site_access() });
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
