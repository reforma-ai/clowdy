import { Button } from '@clowdy/components/Button';
import { openConfirmModal } from '@clowdy/components/modals';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';

import type { DeviceTool } from '@clowdy/protocol';

/** Starts the install of a tool, after the person accepted its terms (`licenseAccepted`) when its installer would accept them without asking. */
export function confirmToolLicense(tool: DeviceTool, install: (licenseAccepted?: true) => void): void {
    if (!tool.licenseUrl) {
        install();
        return;
    }

    openConfirmModal({
        title: m.desktop_install_name({ name: tool.name }),
        message: (
            <Text variant="md" color="secondary">
                {m.desktop_tools_license()}{' '}
                <Button variant="inline" color="primary" href={tool.licenseUrl} target="_blank" rel="noreferrer">
                    {m.desktop_tools_license_read()}
                </Button>
            </Text>
        ),
        confirmLabel: m.desktop_tools_license_accept(),
        confirmColor: 'contrast',
        initialFocus: 'cancel',
        // Not awaited, so the dialog closes at once: the install has a window of its own.
        onConfirm: () => install(true),
    });
}
