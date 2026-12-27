import { Chip } from '@clowdy/components/Chip';
import * as m from '@clowdy/i18n/messages';

import { useRootStore } from '../../stores';
import { DeviceIcon } from '../backends/DeviceIcon';
import styles from './ChatDevice.module.css';

/** The device an existing chat belongs to, in the same place as the draft's device picker. */
export function ChatDevice({ daemonId }: { daemonId: string }) {
    const root = useRootStore();
    const name = root.daemonLabel(daemonId);
    const description = m.desktop_runs_on_name({ name });

    return (
        <Chip
            className={styles.device}
            icon={<DeviceIcon daemonId={daemonId} />}
            size="sm"
            shape="pill"
            aria-label={description}
            tooltip={description}
            tooltipPlacement="top"
        >
            <span className={styles.name}>{name}</span>
        </Chip>
    );
}
