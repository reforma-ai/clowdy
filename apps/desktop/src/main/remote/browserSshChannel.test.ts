import { once } from 'node:events';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, test } from 'vitest';

import { openBrowserSshChannel } from './browserSshChannel';
import { sshPaths } from './ssh';

const dirs: string[] = [];
function fixture(body: string) {
    const dir = mkdtempSync(path.join(tmpdir(), 'clowdy-ssh-channel-'));
    dirs.push(dir);
    const script = path.join(dir, 'ssh');
    writeFileSync(script, `#!/bin/sh\nprintf '%s\n' "$@" > "$SSH_ARGV_FILE"\n${body}\n`);
    chmodSync(script, 0o700);
    return { dir, env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, SSH_ARGV_FILE: path.join(dir, 'args') } };
}
afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test('opens a verified stdio forwarding channel before returning and propagates cancellation', async () => {
    const { dir, env } = fixture(
        'while IFS= read -r line; do [ "$line" = "$(printf \'\\r\')" ] && break; done\nprintf \'HTTP/1.1 204 No Content\\r\\n\\r\\n\'\nexec cat'
    );
    const controller = new AbortController();
    const channel = await openBrowserSshChannel({
        target: { host: 'remote-alias' },
        paths: sshPaths('/tmp/known hosts'),
        daemonPort: 12345,
        signal: controller.signal,
        env,
    });
    const args = readFileSync(path.join(dir, 'args'), 'utf8').split('\n');
    expect(args).toContain('StrictHostKeyChecking=yes');
    expect(args).toContain('ClearAllForwardings=yes');
    expect(args.slice(-5, -1)).toEqual(['-W', '127.0.0.1:12345', '--', 'remote-alias']);
    channel.write('synthetic-data');
    expect((await once(channel, 'data'))[0].toString()).toBe('synthetic-data');
    channel.on('error', () => undefined);
    const closed = new Promise<void>(resolve => channel.once('close', resolve));
    controller.abort();
    await closed;
});

test('fails before exposing a channel when the peer sends an invalid response', async () => {
    const { env } = fixture("printf 'HTTP/1.1 200 OK\\r\\nContent-Length: 0\\r\\n\\r\\n'");
    await expect(
        openBrowserSshChannel({
            target: { host: 'remote-alias' },
            paths: sshPaths('/tmp/known'),
            daemonPort: 12345,
            signal: new AbortController().signal,
            env,
        })
    ).rejects.toThrow();
});

test('rejects a 204 response with transfer encoding before exposing a channel', async () => {
    const { env } = fixture("printf 'HTTP/1.1 204 No Content\\r\\nTransfer-Encoding: 0\\r\\n\\r\\n'");
    await expect(
        openBrowserSshChannel({
            target: { host: 'remote-alias' },
            paths: sshPaths('/tmp/known'),
            daemonPort: 12345,
            signal: new AbortController().signal,
            env,
        })
    ).rejects.toThrow();
});

test('rejects invalid SSH login settings before launching SSH', async () => {
    const { dir, env } = fixture('exit 1');
    await expect(
        openBrowserSshChannel({
            target: { host: 'remote-alias', user: '-oProxyCommand=bad' },
            paths: sshPaths('/tmp/known'),
            daemonPort: 12345,
            signal: new AbortController().signal,
            env,
        })
    ).rejects.toThrow();
    expect(() => readFileSync(path.join(dir, 'args'))).toThrow();
});

test('rejects an invalid daemon port before launching SSH', async () => {
    const { dir, env } = fixture('exit 1');
    await expect(
        openBrowserSshChannel({
            target: { host: 'remote-alias' },
            paths: sshPaths('/tmp/known'),
            daemonPort: 65536,
            signal: new AbortController().signal,
            env,
        })
    ).rejects.toThrow();
    expect(() => readFileSync(path.join(dir, 'args'))).toThrow();
});

test('cancels while waiting for the SSH handshake', async () => {
    const { env } = fixture('exec sleep 20');
    const controller = new AbortController();
    const channel = openBrowserSshChannel({
        target: { host: 'remote-alias' },
        paths: sshPaths('/tmp/known'),
        daemonPort: 12345,
        signal: controller.signal,
        env,
    });
    controller.abort();
    await expect(channel).rejects.toThrow();
});
