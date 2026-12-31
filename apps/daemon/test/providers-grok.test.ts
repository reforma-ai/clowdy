import { afterEach, beforeEach, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
        '#!/bin/sh\n[ "$1" = login ] && [ "$2" = --device-auth ] || exit 1\necho "Open this URL in a browser to sign in:"\necho\necho "  https://cursor.com/api/auth/login?surface=grok-build"\necho\necho "Waiting for the sign-in to finish..."\nsleep 30\n'
    );
    chmodSync(path, 0o755);
    const service = serviceFor(path);
    const agent = () => service.decorate([info])[0]!;

    try {
        expect(agent().canSignIn).toBe(true);
        service.signIn('grok');
        for (let i = 0; i < 200 && !agent().signInSession?.url; i++) await Bun.sleep(20);
        expect(agent().signInSession).toMatchObject({
            step: 'waiting',
            url: 'https://cursor.com/api/auth/login?surface=grok-build',
        });
        // One link and nothing to type: it ends by itself.
        expect(agent().signInSession?.code).toBeUndefined();
        expect(agent().signInSession?.pasteCode).toBeUndefined();
        service.cancelSignIn('grok');
        for (let i = 0; i < 200 && agent().signInSession?.step !== 'cancelled'; i++) await Bun.sleep(20);
        expect(agent().signInSession?.step).toBe('cancelled');
    } finally {
        service.stop();
    }
});

test('publishes who is signed in to Grok, and that nobody is after a sign-out', async () => {
    const path = join(root, 'grok');
    const answer = join(root, 'whoami.json');
    writeFileSync(
        path,
        `#!/bin/sh\n[ "$1" = whoami ] && exec cat '${answer}'\n[ "$1" = usage ] && { echo '{"status":"noBillingData"}'; exit 0; }\nexit 99\n`
    );
    chmodSync(path, 0o755);
    writeFileSync(answer, JSON.stringify({ isAuthenticated: true, userInfo: { email: 'ada@example.com' } }));

    const service = serviceFor(path);

    try {
        await service.readNow('grok');
        expect(service.decorate([info])[0]).toMatchObject({
            signIn: { status: 'signed-in', account: { method: 'subscription', email: 'ada@example.com' } },
            usage: { state: 'unavailable', detail: 'Grok Build has no plan usage to show' },
        });

        writeFileSync(answer, JSON.stringify({ isAuthenticated: false, message: 'Not logged in' }));
        await service.readNow('grok');
        expect(service.decorate([info])[0]?.signIn).toMatchObject({ status: 'signed-out' });
    } finally {
        service.stop();
    }
});
