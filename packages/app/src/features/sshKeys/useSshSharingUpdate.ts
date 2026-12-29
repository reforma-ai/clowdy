import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { useState } from 'react';

import { sshKeySharing } from './sshKeySharing';

import type { SshSharingUpdate } from '../../bridge/sshKeys';

/** Saves a change of the shared SSH keys. `saving` names the control that waits for it. */
export function useSshSharingUpdate() {
    const [saving, setSaving] = useState<string>();
    const update = async (control: string, change: SshSharingUpdate) => {
        setSaving(control);
        try {
            await sshKeySharing.update(change);
        } catch {
            toast.error({ message: m.desktop_ssh_share_save_failed() });
        } finally {
            setSaving(undefined);
        }
    };
    return { saving, update };
}
