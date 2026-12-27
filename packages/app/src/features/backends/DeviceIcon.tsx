import { Server } from '@clowdy/icons/14';
import {
    OsAlmalinux,
    OsAlpine,
    OsArch,
    OsCentos,
    OsDebian,
    OsFedora,
    OsKali,
    OsLinux,
    OsLinuxMint,
    OsManjaro,
    OsNixos,
    OsOpensuse,
    OsPop,
    OsRaspbian,
    OsRedhat,
    OsUbuntu,
    OsWindows,
} from '@clowdy/icons/assets';
import { Apple } from '@clowdy/icons/logo';
import { canonicalizeLinuxDistro, type KnownLinuxDistro } from '@clowdy/protocol';
import { observer } from 'mobx-react-lite';

import { useOptionalRootStore } from '../../stores/hooks';

import type { DeviceSystem } from '../../stores/RootStore';

const LINUX_DISTRO_ICONS: Record<KnownLinuxDistro, typeof OsLinux> = {
    ubuntu: OsUbuntu,
    debian: OsDebian,
    fedora: OsFedora,
    arch: OsArch,
    alpine: OsAlpine,
    centos: OsCentos,
    redhat: OsRedhat,
    nixos: OsNixos,
    manjaro: OsManjaro,
    linuxmint: OsLinuxMint,
    opensuse: OsOpensuse,
    kali: OsKali,
    pop: OsPop,
    almalinux: OsAlmalinux,
    raspbian: OsRaspbian,
};

/** The logo of a device's system: Apple's, Windows', the one of its Linux distribution or Tux, and a server while the system is not known. */
export function systemIcon({ platform, distro }: DeviceSystem = {}): typeof OsLinux {
    if (platform === 'darwin') return Apple;
    if (platform === 'windows') return OsWindows;
    if (!platform && !distro) return Server;

    const known = canonicalizeLinuxDistro(distro);
    return known ? LINUX_DISTRO_ICONS[known] : OsLinux;
}

/** The logo of a device in a list of devices, by its daemon. Settings > Cloud & Devices shows the same one. */
export const DeviceIcon = observer(function DeviceIcon({
    daemonId,
    size = 14,
    className,
}: {
    daemonId: string;
    size?: number;
    className?: string;
}) {
    const Icon = systemIcon(useOptionalRootStore()?.daemonSystem?.(daemonId));

    return <Icon size={size} className={className} aria-hidden="true" />;
});
