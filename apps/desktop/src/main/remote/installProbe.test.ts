import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { INSTALL_PROBE_COMMAND } from './installProbe';

let dir: string;
beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'clowdy-probe-'));
    mkdirSync(path.join(dir, 'bin'));
    writeFileSync(path.join(dir, 'bin', 'systemctl'), '#!/bin/sh\nprintf "not-found\\n"\n', { mode: 0o755 });
    writeFileSync(path.join(dir, 'bin', 'uname'), '#!/bin/sh\n[ "$1" = -s ] && echo Linux || echo x86_64\n', {
        mode: 0o755,
    });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function probe(extra: Record<string, string> = {}) {
    return spawnSync('sh', ['-c', INSTALL_PROBE_COMMAND], {
        encoding: 'utf8',
        env: { HOME: dir, PATH: `${dir}/bin:/usr/bin:/bin`, ...extra },
    });
}

// The probe runs on the Linux server; the macOS release job executes this shell fixture.
describe.skipIf(process.platform === 'win32')('installation probe', () => {
    it('identifies an empty Linux account and its architecture', () => {
        const result = probe();
        expect([result.status, result.stdout]).toEqual([0, 'x64']);
    });

    it('allows retry when the first install left only its lock file', () => {
        const server = path.join(dir, '.local/share/clowdy/server');
        mkdirSync(server, { recursive: true });
        writeFileSync(path.join(server, '.lock'), '');
        const result = probe();
        expect([result.status, result.stdout]).toEqual([0, 'x64']);
    });

    it.each(['.lock', '.other'])('refuses an unexpected symlink at %s in the server directory', name => {
        const server = path.join(dir, '.local/share/clowdy/server');
        mkdirSync(server, { recursive: true });
        symlinkSync('missing', path.join(server, name));
        expect(probe().status).toBe(41);
    });

    it('refuses stale daemon data even when the server directory only contains its lock', () => {
        const server = path.join(dir, '.local/share/clowdy/server');
        mkdirSync(server, { recursive: true });
        writeFileSync(path.join(server, '.lock'), '');
        const data = path.join(dir, '.local/share/clowdy/daemon');
        mkdirSync(data, { recursive: true });
        writeFileSync(path.join(data, 'daemon.json'), '{}');
        expect(probe().status).toBe(41);
    });

    it('refuses custom server paths instead of guessing', () => {
        expect(probe({ CLOWDY_DATA_DIR: '/elsewhere' }).status).toBe(40);
    });

    it('refuses an existing service', () => {
        execFileSync('sh', ['-c', `printf '#!/bin/sh\necho loaded\n' > "$1/bin/systemctl"`, 'sh', dir]);
        expect(probe().status).toBe(41);
    });

    it('succeeds when systemctl --user cannot connect to a session bus', () => {
        execFileSync('sh', ['-c', `printf '#!/bin/sh\nexit 1\n' > "$1/bin/systemctl"`, 'sh', dir]);
        const result = probe();
        expect([result.status, result.stdout]).toEqual([0, 'x64']);
    });

    it('succeeds when systemctl is missing from PATH', () => {
        rmSync(path.join(dir, 'bin', 'systemctl'));
        symlinkSync('/bin/sh', path.join(dir, 'bin', 'sh'));
        const result = probe({ PATH: `${dir}/bin` });
        expect([result.status, result.stdout]).toEqual([0, 'x64']);
    });

    it('still refuses stale daemon data when systemctl is unavailable', () => {
        execFileSync('sh', ['-c', `printf '#!/bin/sh\nexit 1\n' > "$1/bin/systemctl"`, 'sh', dir]);
        const data = path.join(dir, '.local/share/clowdy/daemon');
        mkdirSync(data, { recursive: true });
        writeFileSync(path.join(data, 'daemon.json'), '{}');
        expect(probe().status).toBe(41);
    });
});
