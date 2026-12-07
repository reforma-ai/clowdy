import { expect, test } from 'bun:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { WindowsAppTokenStore, WindowsDpapi } from '../src/github/appWindowsStore';

import type { DpapiRequest } from '../src/github/appWindowsStore';

const token = { accessToken: 'mock-access', refreshToken: 'mock-refresh', expiresAt: 1000, refreshExpiresAt: 2000 };

test('Windows storage pipes secrets to user-bound DPAPI and persists ciphertext only', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clowdy-dpapi-test-'));
    const calls: DpapiRequest[] = [];
    let plaintext = '';
    const dpapi = new WindowsDpapi({
        platform: 'win32',
        systemRoot: 'C:\\Windows',
        transport: async request => {
            calls.push(request);
            const input = JSON.parse(request.input);
            if (input.action === 'protect') {
                plaintext = input.value;
                return JSON.stringify({ value: 'ZW5jcnlwdGVk' });
            }
            expect(input.value).toBe('ZW5jcnlwdGVk');
            return JSON.stringify({ value: plaintext });
        },
    });
    try {
        const store = new WindowsAppTokenStore(directory, dpapi);
        expect(await store.read()).toBeNull();
        await store.write(token);
        expect(await readFile(join(directory, 'tokens.dpapi'), 'utf8')).toBe('ZW5jcnlwdGVk');
        expect(await store.read()).toEqual(token);
        for (const call of calls) {
            expect(JSON.stringify({ args: call.args, env: call.env, executable: call.executable })).not.toContain(
                'mock-access'
            );
            expect(call.executable).toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
            const script = Buffer.from(call.args.at(-1)!, 'base64').toString('utf16le');
            expect(script).toContain('DataProtectionScope]::CurrentUser');
            expect(call.env).toEqual({ SystemRoot: 'C:\\Windows' });
        }
        await store.clear();
        expect(await store.read()).toBeNull();
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
});

test('locked DPAPI fails closed, preserves ciphertext and sanitizes transport failures', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clowdy-dpapi-test-'));
    let locked = false;
    const dpapi = new WindowsDpapi({
        platform: 'win32',
        systemRoot: 'C:\\Windows',
        transport: async () => {
            if (locked) throw new Error('mock-access sensitive subprocess stderr');
            return JSON.stringify({ value: 'ZW5jcnlwdGVk' });
        },
    });
    try {
        const store = new WindowsAppTokenStore(directory, dpapi);
        await store.write(token);
        locked = true;
        await expect(store.write({ ...token, accessToken: 'replacement' })).rejects.toThrow(
            'GitHub credentials could not be saved'
        );
        expect(await readFile(join(directory, 'tokens.dpapi'), 'utf8')).toBe('ZW5jcnlwdGVk');
        await expect(store.read()).rejects.toThrow('GitHub credentials unavailable');
        await expect(dpapi.transform('protect', 'mock-access')).rejects.toThrow('GitHub secure storage unavailable');
        await store.clear();
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
});

test('unsupported platform and malformed DPAPI responses never return a token', async () => {
    await expect(new WindowsDpapi({ platform: 'linux' }).transform('protect', 'mock-access')).rejects.toThrow(
        'GitHub secure storage unavailable'
    );
    for (const output of ['not-json', '{"value":""}', '{"value":"plaintext!"}']) {
        const dpapi = new WindowsDpapi({ platform: 'win32', systemRoot: 'C:\\Windows', transport: async () => output });
        await expect(dpapi.transform('protect', 'mock-access')).rejects.toThrow('GitHub secure storage unavailable');
    }
});
