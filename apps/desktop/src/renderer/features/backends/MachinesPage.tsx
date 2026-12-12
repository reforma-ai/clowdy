import { Chip } from '@clowdy/components/Chip';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Text } from '@clowdy/components/Text';
import { OsLinux, OsWindows } from '@clowdy/icons/assets';
import { Apple } from '@clowdy/icons/logo';
import { observer } from 'mobx-react-lite';
import { useEffect } from 'react';

import { CardRow } from '../../shared/CardRow';
import { thisComputerName } from '../remote/remoteView';
import { backends } from './backendsStore';
import { isThisComputer, platformLabel } from './backendsView';

import type { BackendMachinePlatform, BackendMachineView } from '@clowdy/protocol';

const DESCRIPTION = 'Manage the computers that run Clowdy and its agents';
const PLATFORM_ICONS = { darwin: Apple, linux: OsLinux, windows: OsWindows };

function localPlatform(platform: string | undefined = globalThis.window?.desktop?.platform): BackendMachinePlatform {
    if (platform === 'win32') return 'windows';
    if (platform === 'linux') return 'linux';
    return 'darwin';
}

function findThisComputer(): BackendMachineView | undefined {
    const ordered = [
        ...backends.connected.filter(connection => connection.kind === 'local'),
        ...backends.connected.filter(connection => connection.kind !== 'local'),
    ];
    for (const connection of ordered) {
        const machines = backends.directories.get(connection.id)?.machines ?? [];
        const match = machines.find(machine =>
            isThisComputer(machine, connection.backendId, backends.worker.memberships)
        );
        if (match) return match;
    }
    return undefined;
}

/**
 * Settings > Machines: clean slate showing only this computer's card while the new multi-device UI is built.
 */
export const MachinesPage = observer(function MachinesPage() {
    useEffect(() => {
        if (backends.bridge) void backends.refresh();
    }, []);

    const machine = findThisComputer();
    const fallbackName = thisComputerName();
    const name = machine?.name ?? fallbackName;
    const platform = machine?.platform ?? localPlatform();
    const PlatformIcon = PLATFORM_ICONS[platform];
    const details = machine?.arch ? `${platformLabel(platform)}, ${machine.arch}` : platformLabel(platform);

    return (
        <SettingsLayout.Page description={DESCRIPTION}>
            <section aria-label={name}>
                <CardRow
                    icon={<PlatformIcon size={20} aria-hidden />}
                    title={
                        <Text variant="md" weight="medium" truncate>
                            {name}
                        </Text>
                    }
                    marks={
                        machine && machine.name !== fallbackName ? (
                            <Chip size="xs" shape="pill" tone="accent">
                                {fallbackName}
                            </Chip>
                        ) : undefined
                    }
                >
                    <Text variant="sm" color="secondary">
                        {details}
                    </Text>
                </CardRow>
            </section>
        </SettingsLayout.Page>
    );
});
