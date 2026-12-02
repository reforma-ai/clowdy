import { afterEach, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { grok } from '../src/providers/grok';
import { ProvidersService } from '../src/providers/service';

import type { AgentInfo } from '@clowdy/protocol';
import type { AgentRegistry } from '../src/engine/acp/registry';

const root = mkdtempSync(join(tmpdir(), 'clowdy-grok-'));
afterEach(() => rmSync(root, { recursive: true, force: true }));

test('offers Grok device sign-in and allows cancelling it', async () => {
    const path = join(root, 'grok');
    writeFileSync(
        path,
        '#!/bin/sh\n[ "$1" = login ] && [ "$2" = --device-auth ] || exit 1\necho "Visit https://example.com/device and enter ABCD-1234"\nsleep 30\n'
    );
    chmodSync(path, 0o755);
    const info: AgentInfo = {
        id: 'grok',
        name: 'Grok Build',
        custom: false,
        enabled: true,
        status: 'ready',
        launch: 'grok',
    };
    const registry = {
        probeTarget: async () => ({ program: path, env: { PATH: process.env.PATH ?? '' } }),
        list: async () => [info],
        nameOf: () => 'Grok Build',
    } as unknown as AgentRegistry;
    const service = new ProvidersService({ registry, providers: [grok], announce: () => {}, cwd: root });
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
