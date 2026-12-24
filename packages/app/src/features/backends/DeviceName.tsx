import { Button } from '@clowdy/components/Button';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { EditPen } from '@clowdy/icons/14';

import styles from './Backends.module.css';

export function DeviceName({ name, onRename }: { name: string; onRename?: () => void }) {
    return (
        <div className={styles.deviceName}>
            <Text variant="md" weight="medium" truncate>
                {name}
            </Text>
            {onRename && (
                <Button
                    variant="filling"
                    color="secondary"
                    size="xs"
                    iconOnly
                    className={styles.renameDeviceButton}
                    aria-label={m.common_rename()}
                    tooltip={m.common_rename()}
                    onPress={onRename}
                >
                    <EditPen size={14} aria-hidden />
                </Button>
            )}
        </div>
    );
}
