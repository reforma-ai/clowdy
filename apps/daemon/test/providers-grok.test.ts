import { afterEach, beforeEach, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { grok } from '../src/providers/grok';
import { ProvidersService } from '../src/providers/service';

import type { AgentInfo } from '@clowdy/protocol';
import type { AgentRegistry } from '../src/engine/acp/registry';

let root: string;

beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'clowdy-grok-'));
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

const info: AgentInfo = {
    id: 'grok',
    name: 'Grok Build',
    custom: false,
    enabled: true,
    status: 'ready',
    launch: 'grok',
};

/** A service that reads the Grok at `path` with a home of its own: the tests never look at the login of the person running them. */
function serviceFor(path: string) {
    const registry = {
        probeTarget: async () => ({ program: path, env: { PATH: process.env.PATH ?? '' } }),
        list: async () => [info],
        nameOf: () => 'Grok Build',
    } as unknown as AgentRegistry;

    return new ProvidersService({
        registry,
        providers: [grok],
        announce: () => {},
        cwd: root,
        home: join(root, 'home'),
    });
}

test('offers Grok device sign-in and allows cancelling it', async () => {
    const path = join(root, 'grok');
    writeFileSync(
        path,
        '#!/bin/sh\n[ "$1" = login ] && [ "$2" = --device-auth ] || exit 1\necho "Visit https://example.com/device and enter ABCD-1234"\nsleep 30\n'
    );
    chmodSync(path, 0o755);
    const service = serviceFor(path);
    const agent = () => service.decorate([info])[0]!;

    try {
        expect(agent().canSignIn).toBe(true);
        service.signIn('grok');
        for (let i = 0; i < 200 && !agent().signInSession?.code; i++) await Bun.sleep(20);
        expect(agent().signInSession).toMatchObject({
            step: 'waiting',
            url: 'https://example.com/device',
            code: 'ABCD-1234',
        });
        service.cancelSignIn('grok');
        for (let i = 0; i < 200 && agent().signInSession?.step !== 'cancelled'; i++) await Bun.sleep(20);
        expect(agent().signInSession?.step).toBe('cancelled');
    } finally {
        service.stop();
    }
});

test('publishes who is signed in to Grok and why its usage is unavailable, from auth.json and a fake program', async () => {
    const path = join(root, 'grok');
    writeFileSync(
        path,
        '#!/bin/sh\n[ "$1" = usage ] && [ "$2" = --json ] || exit 99\necho "Error: `grok usage` can\'t show your plan\'s usage here yet. Run /usage inside grok instead." >&2\nexit 1\n'
    );
    chmodSync(path, 0o755);
    mkdirSync(join(root, 'home', '.grok'), { recursive: true });
    writeFileSync(
        join(root, 'home', '.grok', 'auth.json'),
        JSON.stringify({
            'https://auth.x.ai::b1a00492-073a-47ea-816f-4c329264a828': {
                key: 'access-token-value',
                auth_mode: 'oidc',
                create_time: new Date().toISOString(),
                expires_at: new Date(Date.now() + 3_600_000).toISOString(),
                refresh_token: 'refresh-token-value',
                email: 'ada@example.com',
                oidc_issuer: 'https://auth.x.ai',
            },
        })
    );

    const service = serviceFor(path);

    try {
        await service.readNow('grok');

        const agent = service.decorate([info])[0]!;

        expect(agent.signIn).toMatchObject({
            status: 'signed-in',
            account: { method: 'subscription', email: 'ada@example.com' },
        });
        expect(agent.usage).toEqual({
            state: 'unavailable',
            windows: [],
            detail: 'Grok Build shows its plan usage only in its own screen, with /usage',
        });
        expect(JSON.stringify(agent)).not.toContain('token-value');

        rmSync(join(root, 'home', '.grok', 'auth.json'));
        await service.readNow('grok');
        expect(service.decorate([info])[0]?.signIn).toMatchObject({ status: 'signed-out' });
    } finally {
        service.stop();
    }
});
