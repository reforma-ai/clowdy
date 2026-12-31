import { Button } from '@clowdy/components/Button';
import { Menu, MenuItem } from '@clowdy/components/List';
import { Spinner } from '@clowdy/components/Spinner';
import { SplitButton } from '@clowdy/components/SplitButton';
import * as m from '@clowdy/i18n/messages';

import { LinkButton } from '../../../shared/LinkButton';

import type { ReactNode } from 'react';

export interface InstallActionsProps {
    label?: string;
    menuItems?: ReactNode;
    /** The daemon has an installer for it here: Install runs it, with no question (the press is the consent). */
    canInstall: boolean;
    /** The provider also offers an interactive install into the person's own environment (a menu item of Install). */
    canInstallGlobally?: boolean;
    /** What the installer runs, for the tooltip. */
    installCommand?: string;
    /** The tool's own installation instructions: a menu item of Install, and the whole action where there is no installer. */
    installGuide?: string;
    /** What the guide's button says and shows when the address is not a guide, such as a store's page. */
    guideLabel?: string;
    guideIcon?: ReactNode;
    /** An install runs: the button is gone, and the card says so. */
    isRunning?: boolean;
    /** The command is on its way. */
    isPending: boolean;
    /** The program is being looked for again. */
    isChecking: boolean;
    /** What the tooltip says when the daemon gives no command: Clowdy's own copy is made. */
    fallbackTooltip?: string;
    /** What the tooltip says of the command the daemon runs. A provider's is the vendor's own installer; a package manager's is not. */
    commandTooltip?: (command: string) => string;
    onInstall: () => void;
    onInstallGlobally?: () => void;
    onCheckAgain: () => void;
}

/**
 * The install of a missing program, as a provider's card has it: a filled Install with a menu (Install globally where there is one, Open installation guide, Check again), or,
 * where nothing can be installed from here, the guide and Check again as two buttons.
 */
export function InstallActions({
    label = m.desktop_provider_install(),
    menuItems,
    canInstall,
    canInstallGlobally,
    installCommand,
    installGuide,
    guideLabel = m.desktop_provider_guide_open(),
    guideIcon,
    isRunning,
    isPending,
    isChecking,
    fallbackTooltip = m.desktop_settings_provider_install_for_clowdy(),
    commandTooltip = command => m.desktop_settings_provider_runs_installer({ command }),
    onInstall,
    onInstallGlobally,
    onCheckAgain,
}: InstallActionsProps) {
    if (canInstall || canInstallGlobally) {
        if (isRunning) return null;

        return (
            <SplitButton
                variant="filled"
                color="secondary"
                size="sm"
                isDisabled={!canInstall}
                isPending={isPending}
                spinnerPlacement="start"
                onPress={onInstall}
                tooltip={installCommand ? commandTooltip(installCommand) : fallbackTooltip}
                menuLabel={m.desktop_settings_copy_installation_actions()}
                menuIcon={isChecking ? <Spinner size="inherit" aria-hidden="true" /> : undefined}
                menu={
                    <Menu aria-label={m.desktop_settings_copy_installation_actions()} size="sm">
                        {menuItems}
                        {canInstallGlobally && (
                            <MenuItem text={m.desktop_provider_install_global()} onAction={onInstallGlobally} />
                        )}
                        {installGuide && (
                            <MenuItem href={installGuide} target="_blank" rel="noreferrer" text={guideLabel} />
                        )}
                        <MenuItem
                            text={m.desktop_connections_check_again()}
                            isDisabled={isChecking}
                            onAction={onCheckAgain}
                        />
                    </Menu>
                }
            >
                {label}
            </SplitButton>
        );
    }

    if (!installGuide) return null;

    return (
        <>
            <LinkButton href={installGuide} icon={guideIcon}>
                {guideLabel}
            </LinkButton>
            <Button variant="bordered" size="sm" isPending={isChecking} spinnerPlacement="start" onPress={onCheckAgain}>
                {m.desktop_connections_check_again()}
            </Button>
        </>
    );
}
