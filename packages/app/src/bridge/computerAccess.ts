export interface ComputerAppPermission {
    id: string;
    name: string;
}

export interface ComputerAccessSettings {
    enabled: boolean;
    alwaysAllowed: ComputerAppPermission[];
}

export type ComputerAccessUpdate = { enabled: boolean } | { revoke: string };

export const COMPUTER_ACCESS_CHANNELS = {
    settings: 'desktop:computer-access-settings',
    update: 'desktop:computer-access-update',
    changed: 'desktop:computer-access-changed',
} as const;
