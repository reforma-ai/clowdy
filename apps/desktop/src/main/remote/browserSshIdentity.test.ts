import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test } from 'vitest';

import { freezeBrowserSshIdentity } from './browserSshIdentity';
import { nodeSshRunner, parseHostKey } from './ssh';

test('requires one existing trusted key and rejects unsupported forwarding', async () => {
    const config = { hostname: 'example.test', port: 22, proxied: true, forwards: [] };
    await expect(
        freezeBrowserSshIdentity({
            effective: config,
            user: 'test',
            identityFile: '/tmp/key',
            knownHosts: { keysFor: async () => [] },
            runner: nodeSshRunner(),
            signal: new AbortController().signal,
        })
    ).rejects.toThrow();
    await expect(
        freezeBrowserSshIdentity({
            effective: { ...config, proxied: false },
            user: 'test',
            identityFile: '/tmp/key',
            knownHosts: { keysFor: async () => [] },
            runner: nodeSshRunner(),
            signal: new AbortController().signal,
        })
    ).rejects.toThrow();
});

test('rejects a connection cancelled while reading its trusted key', async () => {
    const controller = new AbortController();
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
        release = resolve;
    });
    const pending = freezeBrowserSshIdentity({
        effective: { hostname: 'example.test', port: 22, proxied: false, forwards: [] },
        user: 'test',
        identityFile: '/tmp/key',
        knownHosts: {
            keysFor: async () => {
                await gate;
                return [];
            },
        },
        runner: nodeSshRunner(),
        signal: controller.signal,
    });
    controller.abort();
    release();
    await expect(pending).rejects.toThrow('SSH binding unavailable');
});

test('cannot open a stream before pinned discovery or after generation abort', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'clowdy-pin-test-'));
    try {
        const file = path.join(dir, 'host');
        if (spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', file]).status !== 0)
            throw new Error('key generation failed');
        const [type, data] = readFileSync(`${file}.pub`, 'utf8').trim().split(/\s+/);
        const key = parseHostKey(type, data);
        if (!key) throw new Error('invalid fixture key');
        const controller = new AbortController();
        const binding = await freezeBrowserSshIdentity({
            effective: { hostname: 'localhost', port: 22, proxied: false, forwards: [] },
            user: 'test',
            identityFile: file,
            knownHosts: { keysFor: async () => [key] },
            runner: nodeSshRunner(),
            signal: controller.signal,
        });
        try {
            expect(() => binding.argumentsFor()).toThrow();
            controller.abort();
            await expect(binding.discover()).rejects.toThrow();
            expect(() => binding.argumentsFor()).toThrow();
        } finally {
            await binding.close();
        }
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
