import { afterAll, describe, expect, test } from 'bun:test';
import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { antigravity } from '../src/providers/antigravity';
import { PROVIDERS } from '../src/providers/builtin';
import { updateCommand } from '../src/providers/updater';
import { cleanTempDirs, tempDir } from './helpers';

import type { ProbeContext } from '../src/providers/types';

afterAll(cleanTempDirs);

/** An `agy` that is the script `body`, called as the provider calls it. */
function agy(body: string): ProbeContext {
    const dir = tempDir('clowdy-agy');
    const program = join(dir, 'agy');

    writeFileSync(program, `#!/bin/sh\n${body}\n`);
    chmodSync(program, 0o755);

    return {
        program,
        env: { PATH: process.env.PATH ?? '' },
        cwd: dir,
        home: dir,
        platform: process.platform,
        fetch,
        now: () => 42,
    };
}

describe('Antigravity provider', () => {
    test('declares what was seen of agy and no sign-in the card cannot finish', () => {
        expect(PROVIDERS).toContain(antigravity);
        expect(antigravity.spec).toMatchObject({
            programs: ['agy'],
            launch: { kind: 'binary', args: ['acp', '--process-per-session'] },
            login: 'agy acp --login',
        });
        // `agy acp --login` waits for the authorization code on its standard input, which the card has no field for.
        expect(antigravity.login).toBeUndefined();
        expect(updateCommand(antigravity)).toBe('agy update');
        expect(antigravity.models).toBeUndefined();
        expect(antigravity.spec.compact).toBeUndefined();
    });

    test('says signed out for the message agy printed signed out, and signed in when it lists', async () => {
        const out = agy(
            '[ "$1" = models ] || exit 2\necho "Fetching available models..."\necho "Error: Please sign in to view available models. Launch the CLI without arguments to sign in." >&2\nexit 1'
        );
        const lists = agy('[ "$1" = models ] || exit 2\necho "Fetching available models..."\necho "gemini-3-pro"');

        expect(await antigravity.read!(out)).toMatchObject({
            signIn: { status: 'signed-out' },
            usage: { state: 'unavailable' },
        });
        expect(await antigravity.read!(lists)).toMatchObject({ signIn: { status: 'signed-in' } });
    });

    test('does not call a failure that is not about signing in a sign-out', async () => {
        expect(await antigravity.read!(agy('echo "Error: could not reach the server" >&2\nexit 1'))).toMatchObject({
            signIn: { status: 'unknown', detail: expect.any(String) },
        });
        expect(await antigravity.read!({ ...agy('exit 0'), program: '/nonexistent/agy' })).toMatchObject({
            signIn: { status: 'unknown' },
        });
    });
});
