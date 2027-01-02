import { TransportError } from './transport';

import type { SshKeyRotation, SshKeySetup, SshKeyType } from '@clowdy/protocol';

/**
 * What the fixture's machine has in `~/.ssh` (the page's `&sshkey=`), nothing without it: a key (`ready`), one with a passphrase (`locked`), no OpenSSH (`no_ssh`), or a daemon from before
 * keys were shown (`old`).
 */
export type FixtureSshKeyScript = 'ready' | 'locked' | 'no_ssh' | 'old';

export const FIXTURE_SSH_KEY_SCRIPTS: readonly FixtureSshKeyScript[] = ['ready', 'locked', 'no_ssh', 'old'];

export const FIXTURE_SSH_KEY =
    'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIG1O0HpGDJGz1de5x9qYBGwKHp60DT3IeY6c1hEfxA2x clowdy@docker-2';
export const FIXTURE_RSA_KEY = `ssh-rsa ${'AAAAB3NzaC1yc2EAAAADAQABAAACAQ'.padEnd(716, 'Zk7')} clowdy@docker-2`;

export class FixtureSshKey {
    readonly #script: FixtureSshKeyScript | undefined;
    readonly #made = new Set<SshKeyType | 'default'>();
    readonly #rotations = new Map<SshKeyType | 'default', number>();

    constructor(script?: FixtureSshKeyScript) {
        this.#script = script;
        if (script === 'ready' || script === 'locked') this.#made.add('default');
    }

    read(type?: SshKeyType): SshKeySetup {
        if (this.#script === 'old') throw new TransportError('GET /v1/ssh-key is not served on this socket', 501);
        if (this.#script === 'no_ssh') return { installed: false };
        if (!this.#made.has(type ?? 'default')) return { installed: true };

        const key = type ? FIXTURE_RSA_KEY : FIXTURE_SSH_KEY;
        const rotations = this.#rotations.get(type ?? 'default');
        return {
            installed: true,
            key: {
                publicKey: rotations ? key.replace('AA', 'AB'.repeat(rotations)) : key,
                path: type ? '~/.ssh/id_rsa' : '~/.ssh/id_ed25519',
                ...(this.#script === 'locked' ? { locked: true as const } : { canRotate: true as const }),
            },
        };
    }

    create(type?: SshKeyType): SshKeySetup {
        if (this.#script !== 'old' && this.#script !== 'no_ssh') this.#made.add(type ?? 'default');
        return this.read(type);
    }

    rotate({ type, path, publicKey }: SshKeyRotation): SshKeySetup {
        const { key } = this.read(type);
        if (!key?.canRotate || key.path !== path || key.publicKey !== publicKey) {
            throw new TransportError('The SSH key changed or cannot be replaced. Refresh it and try again', 409);
        }
        const name = type ?? 'default';
        this.#rotations.set(name, (this.#rotations.get(name) ?? 0) + 1);
        return this.read(type);
    }
}
