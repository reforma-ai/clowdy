import { Button } from '@clowdy/components/Button';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import * as m from '@clowdy/i18n/messages';

export function SystemAccessLink({ description, onOpen }: { description: string; onOpen: () => void }) {
    return (
        <SettingsLayout.Row title={m.desktop_system_access()} description={description}>
            <Button size="sm" variant="ghost" onPress={onOpen}>
                {m.desktop_computer_use_open_system_access()}
            </Button>
        </SettingsLayout.Row>
    );
}
