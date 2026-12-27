import { Button } from '@clowdy/components/Button';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Switch } from '@clowdy/components/Switch';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { observer } from 'mobx-react-lite';
import { useEffect } from 'react';

import { useRootStore } from '../../stores';

/**
 * The card at the top of Settings > Browser: the switch that turns the built-in browser off, which removes the Browser tab and every way to it and blocks agent access to the embedded browser.
 * The switch is the daemon's setting (`BrowserSettingsStore`), so it waits for the daemon's answer before it can be moved, and says when it could not read or confirm it.
 */
export const BrowserEnabledCard = observer(function BrowserEnabledCard() {
    const { browserSettings: store } = useRootStore();
    useEffect(() => {
        if (store.status === 'idle') void store.load();
    }, [store]);
    const failed = store.error !== undefined;

    return (
        <SettingsLayout.Card>
            <SettingsLayout.Row
                searchId="browser.enabled"
                title={m.desktop_connections_built_in_browser()}
                description={
                    store.error === 'load'
                        ? m.desktop_connections_could_not_load_browser_settings()
                        : store.error === 'unknown'
                          ? m.desktop_connections_could_not_confirm_browser_settings()
                          : m.desktop_connections_show_the_browser_tab_and_let_agents_use_it()
                }
            >
                <Switch
                    size="sm"
                    aria-label={m.desktop_connections_built_in_browser()}
                    isSelected={store.enabled}
                    isDisabled={!store.ready}
                    onChange={enabled =>
                        void store.setEnabled(enabled).then(confirmed => {
                            if (!confirmed)
                                toast.error({ message: m.desktop_connections_could_not_confirm_the_browser_setting() });
                        })
                    }
                />
                {failed && (
                    <Button size="sm" variant="ghost" isDisabled={store.saving} onPress={() => void store.load()}>
                        {m.common_retry()}
                    </Button>
                )}
            </SettingsLayout.Row>
        </SettingsLayout.Card>
    );
});
