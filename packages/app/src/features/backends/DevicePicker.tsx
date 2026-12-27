import { ListBoxItem } from '@clowdy/components/List';
import { Select, type SelectProps } from '@clowdy/components/Select';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';

import { DeviceIcon } from './DeviceIcon';
import styles from './DevicePicker.module.css';

import type { DeviceChoice } from './useDevice';

/** The choice of the device a page or a form acts on. Nothing when there is only one and it is the chosen one. */
export function DevicePicker({
    devices,
    chosenId,
    onChoose,
    size = 'sm',
    variant,
}: {
    devices: readonly DeviceChoice[];
    chosenId: string | undefined;
    onChoose: (daemonId: string) => void;
} & Pick<SelectProps, 'size' | 'variant'>) {
    if (devices.length <= (chosenId ? 1 : 0)) return null;

    return (
        <Select
            aria-label={m.desktop_settings_target_device()}
            className={styles.picker}
            popoverClassName={styles.popover}
            size={size}
            variant={variant}
            placement="bottom end"
            icon={<DeviceIcon daemonId={chosenId ?? ''} />}
            items={devices}
            selectedKey={chosenId ?? null}
            placeholder={m.desktop_settings_target_device()}
            valueDisplay="text"
            onSelectionChange={(key: unknown) => {
                if (typeof key === 'string' && key !== chosenId) onChoose(key);
            }}
        >
            {device => (
                <ListBoxItem
                    id={device.daemonId}
                    textValue={device.name}
                    icon={<DeviceIcon daemonId={device.daemonId} />}
                    description={device.isUnavailable ? m.desktop_conversation_offline() : undefined}
                >
                    <Text slot="label" whitespace="normal" wrap="anywhere">
                        {device.name}
                    </Text>
                </ListBoxItem>
            )}
        </Select>
    );
}
