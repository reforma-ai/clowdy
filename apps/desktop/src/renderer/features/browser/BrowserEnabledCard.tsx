import { Button } from '@clowdy/components/Button';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Switch } from '@clowdy/components/Switch';
import { toast } from '@clowdy/components/Toast';
import { observer } from 'mobx-react-lite';
import { useEffect } from 'react';

import { useRootStore } from '../../stores';

/**
 * The card at the top of Settings > Browser: the switch that turns the built-in browser off, which removes the Browser tab and every way to it and stops agents from getting the browser tool.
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
                title="Built-in browser"
                description={
                    store.error === 'load'
                        ? 'Could not load browser settings'
                        : store.error === 'unknown'
                          ? 'Could not confirm browser settings'
                          : 'Show the Browser tab and let agents use it'
                }
            >
                <Switch
                    size="sm"
                    aria-label="Built-in browser"
                    isSelected={store.enabled}
                    isDisabled={!store.ready}
                    onChange={enabled =>
                        void store.setEnabled(enabled).then(confirmed => {
                            if (!confirmed) toast.error({ message: 'Could not confirm the browser setting' });
                        })
                    }
                />
                {failed && (
                    <Button size="sm" variant="ghost" isDisabled={store.saving} onPress={() => void store.load()}>
                        Retry
                    </Button>
                )}
            </SettingsLayout.Row>
        </SettingsLayout.Card>
    );
});
