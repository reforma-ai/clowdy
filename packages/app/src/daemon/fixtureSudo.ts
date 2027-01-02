import { SUDO_INVALID_PASSWORD_REASON, type SudoApprovalAnswer, type SudoApprovalRequest } from '@clowdy/protocol';

import { TransportError } from './transport';

export const FIXTURE_SUDO_SCRIPTS = ['chat', 'install', 'user', 'expiring', 'many'] as const;
export type FixtureSudoScript = (typeof FIXTURE_SUDO_SCRIPTS)[number];

/** The password the fixture's sudo refuses. It takes any other. */
export const FIXTURE_WRONG_SUDO_PASSWORD = 'wrong';

/** The questions of `&sudoAsk=`. */
export function fixtureSudoRequests(script: FixtureSudoScript, now = Date.now()): SudoApprovalRequest[] {
    const chat: SudoApprovalRequest = {
        id: 'sudo-chat',
        command: 'apt-get install -y postgresql-16 libpq-dev',
        cwd: '/home/max/projects/car-rental',
        user: 'max',
        targetUser: 'root',
        origin: { kind: 'chat', id: 'c-1', title: 'Set up the local database' },
        remember: ['once', 'session'],
        createdAt: now,
        expiresAt: now + 120_000,
    };
    const install: SudoApprovalRequest = {
        ...chat,
        id: 'sudo-install',
        command: 'apt-get install -y chromium',
        cwd: '/home/max',
        origin: { kind: 'install' },
        createdAt: now + 1,
    };
    return {
        chat: [chat],
        install: [install],
        user: [{ ...chat, command: 'psql -c "CREATE DATABASE rental"', targetUser: 'postgres' }],
        expiring: [{ ...chat, expiresAt: now + 15_000 }],
        many: [chat, install],
    }[script];
}

/** The sudo questions of the fixture daemon. `changed` announces each change. */
export class FixtureSudo {
    #requests: SudoApprovalRequest[];

    constructor(
        requests: readonly SudoApprovalRequest[],
        readonly changed: () => void
    ) {
        this.#requests = [...requests];
    }

    list(): SudoApprovalRequest[] {
        return structuredClone(this.#requests);
    }

    set(requests: readonly SudoApprovalRequest[]): void {
        this.#requests = [...requests];
        this.changed();
    }

    answer(id: string, answer: SudoApprovalAnswer): void {
        if (!this.#requests.some(request => request.id === id))
            throw new TransportError('The sudo request is not waiting', 404);
        if (answer.allow && answer.password === FIXTURE_WRONG_SUDO_PASSWORD)
            throw new TransportError('The password is not correct', 403, undefined, {
                reason: SUDO_INVALID_PASSWORD_REASON,
            });
        this.set(this.#requests.filter(request => request.id !== id));
    }
}
