import * as m from '@clowdy/i18n/messages';

import type { SshKeySource } from '../../bridge/sshKeys';

/** The app or place a key is kept in, by the name the user knows it. */
export function sshKeySourceName(source: SshKeySource): string {
    if (source === 'secretive') return 'Secretive';
    if (source === 'onepassword') return '1Password';
    return source === 'file' ? m.desktop_ssh_share_source_file() : m.desktop_ssh_share_source_agent();
}
