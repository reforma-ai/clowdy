import * as m from '@clowdy/i18n/messages';

import type { SshKeySource } from '../../bridge/sshKeys';

/** The app or place a key is kept in, by the name the user knows it. */
export function sshKeySourceName(source: SshKeySource): string {
    if (source === 'secretive') return 'Secretive';
    if (source === 'onepassword') return '1Password';
    if (source === 'secure-enclave') return 'Secure Enclave';
    if (source === 'strongbox') return 'StrongBox';
    if (source === 'keystore') return 'Android Keystore';
    return source === 'file' ? m.desktop_ssh_share_source_file() : m.desktop_ssh_share_source_agent();
}

/** Whether the key is in the hardware of a phone. A question can come before the state that says what this device is. */
export function isPhoneSshKey(source: SshKeySource): boolean {
    return source === 'secure-enclave' || source === 'strongbox' || source === 'keystore';
}
