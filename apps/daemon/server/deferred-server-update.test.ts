import { afterEach, beforeEach, expect, test } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    readlinkSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { sha256 } from '../../desktop/src/main/bundleManifest';
import { signServerManifest } from '../../desktop/src/main/serverManifest';
import { recoverServerUpdate } from './auto-update-background';
import { readPendingUpdate, readUpdateOperation, writeUpdateJson } from './server-update-pending';

import type { ServerUpdateOperation } from '@clowdy/protocol';

const { privateKey, publicKey } = generateKeyPairSync('ed25519', {
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
});
let dir: string;
let workers: ReturnType<typeof Bun.spawn>[];

beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'clowdy-deferred-update-'));
    workers = [];
    for (const version of [41, 42]) {
        const release = join(dir, 'releases', String(version));
        mkdirSync(release, { recursive: true });
        writeFileSync(join(release, 'VERSION'), String(version));
        writeFileSync(join(release, 'PROTOCOL'), '1');
        writeFileSync(
            join(release, 'RELEASE-SOURCE.json'),
            JSON.stringify({ repo: 'fixture/clowdy', publicKey, otherPublicKey: publicKey })
        );
    }
    symlinkSync('releases/41', join(dir, 'current'));
    writeFileSync(join(dir, 'auto-update'), 'on');
    writeFileSync(join(dir, 'busy'), 'active run');
    writeFileSync(join(dir, 'pid'), '123');
    const archive = join(dir, 'fixture.tar.gz');
    expect(Bun.spawnSync(['tar', '-czf', archive, '-C', join(dir, 'releases'), '42']).exitCode).toBe(0);
    const bytes = readFileSync(archive);
    const record = (arch: string) => ({
        name: `clowdy-server-42-linux-${arch}.tar.gz`,
        size: bytes.length,
        sha256: sha256(bytes),
    });
    writeFileSync(
        `${archive}.manifest`,
        signServerManifest(
            { version: 42, protocol: 1, archives: { x64: record('x64'), arm64: record('arm64') } },
            privateKey
        )
    );
    writeFileSync(
        join(dir, 'worker.sh'),
        `
        . '${join(import.meta.dir, 'clowdy-server.sh')}'
        BUN='${process.execPath}'
        CTL_JS='${join(import.meta.dir, 'ctl.ts')}'
        have_systemd() { [ "$FIXTURE_MODE" = systemd ]; }
        service_active() { :; }
        sc() { cat "$SERVER_DIR/pid"; }
        host_arch() { echo x64; }
        data_dir() { echo "$SERVER_DIR/data"; }
        read_health() { :; }
        health_value() {
            case $1 in
            version) current_version ;;
            pid) cat "$SERVER_DIR/pid" ;;
            activeRuns) if [ -f "$SERVER_DIR/busy" ]; then echo 1; else echo 0; fi ;;
            esac
        }
        sleep() { command sleep 0.05; }
        ctl() {
            case $1 in
            auto-update-download)
                echo download >> "$SERVER_DIR/downloads"
                cp "$SERVER_DIR/fixture.tar.gz" "$6"
                cp "$SERVER_DIR/fixture.tar.gz.manifest" "$6.manifest"
                echo '42 1'
                ;;
            server-update-discover) echo '42 1' ;;
            server-background-pid) cat "$SERVER_DIR/pid" ;;
            prepare-auto-update)
                echo reserve >> "$SERVER_DIR/reservations"
                [ ! -f "$SERVER_DIR/reject" ] || return 3
                ! flock -n "$SERVER_DIR/.lock" true || return 99
                ;;
            *) "$BUN" "$CTL_JS" "$@" ;;
            esac
        }
        upgrade_from_dir() {
            [ "$AUTO_UPGRADE" = 1 ] || exit 99
            [ ! -f "$SERVER_DIR/busy" ] || exit 99
            echo backup >> "$SERVER_DIR/backups"
            if [ -f "$SERVER_DIR/fail" ]; then exit "$(cat "$SERVER_DIR/fail")"; fi
            rm "$SERVER_DIR/current"
            ln -s releases/42 "$SERVER_DIR/current"
        }
        if [ "$1" = auto ]; then cmd_auto_update check 123
        elif [ "$1" = accept ]; then cmd_server_update_request 42 another 41 stable
        elif [ "$1" = recover ]; then cmd_server_update_recover "$2"
        else cmd_server_update 42 selected 123; fi
    `
    );
    mkdirSync(join(dir, 'releases/41/bin'));
    writeFileSync(
        join(dir, 'releases/41/bin/clowdy-server'),
        `#!/bin/sh
        export HOME='${dir}' CLOWDY_SERVER_DIR='${dir}' CLOWDY_SERVER_SOURCE_ONLY=1 FIXTURE_MODE=systemd
        if [ "$1" = server-update-recover ]; then
            shift
            exec sh '${join(dir, 'worker.sh')}' recover "$@"
        fi
        echo "$@" >> '${join(dir, 'launches')}'
    `,
        { mode: 0o700 }
    );
});

afterEach(async () => {
    for (const worker of workers) {
        worker.kill();
        await worker.exited;
    }
    rmSync(dir, { recursive: true, force: true });
});

function start(mode = 'manual', launcher = 'systemd') {
    const worker = Bun.spawn(['sh', join(dir, 'worker.sh'), mode], {
        env: {
            PATH: process.env.PATH,
            HOME: dir,
            CLOWDY_SERVER_DIR: dir,
            CLOWDY_SERVER_SOURCE_ONLY: '1',
            FIXTURE_MODE: launcher,
        },
        stdout: 'ignore',
        stderr: 'pipe',
    });
    workers.push(worker);
    return worker;
}

async function until(predicate: () => boolean): Promise<void> {
    const deadline = Date.now() + 8000;
    while (!predicate()) {
        if (Date.now() > deadline) throw new Error(`Timed out: ${JSON.stringify(readUpdateOperation(dir))}`);
        await Bun.sleep(25);
    }
}
const phase = (value: ServerUpdateOperation['phase']) => until(() => readUpdateOperation(dir)?.phase === value);
const idle = () => rmSync(join(dir, 'busy'), { force: true });
const count = (path: string) =>
    existsSync(join(dir, path)) ? readFileSync(join(dir, path), 'utf8').trim().split('\n').length : 0;

test.each(['systemd', 'detached'])(
    'prepares once while busy and activates without another action using %s',
    async launcher => {
        writeFileSync(join(dir, 'auto-update'), 'off');
        const worker = start('manual', launcher);
        await phase('waiting-for-idle');
        expect(readlinkSync(join(dir, 'current'))).toBe('releases/41');
        expect(count('downloads')).toBe(1);
        expect(count('backups')).toBe(0);
        expect(Bun.spawnSync(['flock', '-n', join(dir, '.lock'), 'true']).exitCode).toBe(0);
        expect(await start().exited).toBe(0);
        expect(count('downloads')).toBe(1);
        idle();
        expect(await worker.exited).toBe(0);
        expect(readlinkSync(join(dir, 'current'))).toBe('releases/42');
        expect(readUpdateOperation(dir)).toMatchObject({ id: 'selected', version: 42, status: 'successful' });
        expect(count('backups')).toBe(1);
        expect(readPendingUpdate(dir)).toBeUndefined();
    }
);

test('a rejected reservation waits unlocked without repeated downloads or backups', async () => {
    writeFileSync(join(dir, 'reject'), 'queued workflow or Git write');
    const worker = start();
    await phase('waiting-for-idle');
    idle();
    await until(() => count('reservations') >= 2);
    expect(count('downloads')).toBe(1);
    expect(count('backups')).toBe(0);
    expect(readUpdateOperation(dir)).toMatchObject({ status: 'running', phase: 'waiting-for-idle' });
    rmSync(join(dir, 'reject'));
    expect(await worker.exited).toBe(0);
    expect(count('backups')).toBe(1);
});

test.each(['auto-update', 'release-channel', 'current'])(
    'cancels an automatic pending update when %s changes',
    async field => {
        const worker = start('auto');
        await phase('waiting-for-idle');
        if (field === 'current') {
            rmSync(join(dir, 'current'));
            symlinkSync('releases/42', join(dir, 'current'));
        } else writeFileSync(join(dir, field), field === 'auto-update' ? 'off' : 'dev');
        expect(await worker.exited).toBe(1);
        expect(readUpdateOperation(dir)?.status).toBe('failed');
        expect(count('backups')).toBe(0);
        expect(readPendingUpdate(dir)).toBeUndefined();
    }
);

test('resumes the same operation and archive after the worker and detached daemon restart', async () => {
    const worker = start('manual', 'detached');
    await phase('waiting-for-idle');
    const original = readUpdateOperation(dir)!;
    worker.kill('SIGKILL');
    await worker.exited;
    await until(() => Bun.spawnSync(['flock', '-n', join(dir, '.server-update-worker.lock'), 'true']).exitCode === 0);
    // A new managed daemon has a new PID. Its periodic check recovers manual work even with automatic updates off.
    writeFileSync(join(dir, 'pid'), '456');
    writeFileSync(join(dir, 'auto-update'), 'off');
    const resumed = start('auto', 'detached');
    await until(() => readPendingUpdate(dir)?.attempts === 2);
    idle();
    expect(await resumed.exited).toBe(0);
    expect(count('downloads')).toBe(1);
    expect(readUpdateOperation(dir)).toMatchObject({
        id: original.id,
        startedAt: original.startedAt,
        status: 'successful',
    });
    expect(count('backups')).toBe(1);
    expect(readFileSync(join(dir, 'server-update-selected.log'), 'utf8')).toContain('Installing server release 42');
});

test('a modified retained archive fails before activation', async () => {
    const worker = start();
    await phase('waiting-for-idle');
    writeFileSync(join(dir, '.server-update-package/package.tar.gz'), 'changed');
    idle();
    expect(await worker.exited).not.toBe(0);
    expect(readUpdateOperation(dir)?.status).toBe('failed');
    expect(readlinkSync(join(dir, 'current'))).toBe('releases/41');
    expect(count('backups')).toBe(0);
});

test.each([4, 5])('preserves the existing rollback failure exit %s', async exitCode => {
    writeFileSync(join(dir, 'fail'), String(exitCode));
    idle();
    expect(await start().exited).toBe(exitCode);
    expect(readUpdateOperation(dir)?.status).toBe('failed');
    expect(readPendingUpdate(dir)).toBeUndefined();
});

test('the daemon watchdog relaunches the same pending operation and stops after its recovery budget', async () => {
    const worker = start();
    await phase('waiting-for-idle');
    worker.kill('SIGKILL');
    await worker.exited;
    // A child of the killed shell can still hold its inherited worker lock until it exits.
    await until(() => Bun.spawnSync(['flock', '-n', join(dir, '.server-update-worker.lock'), 'true']).exitCode === 0);
    const operation = readUpdateOperation(dir)!;
    writeUpdateJson(join(dir, 'server-update.json'), { ...operation, startedAt: Date.now() - 60_000 });
    const previous = process.env.CLOWDY_SERVER_BACKGROUND;
    process.env.CLOWDY_SERVER_BACKGROUND = '1';
    try {
        await recoverServerUpdate(dir);
        await until(() => count('launches') === 1);
        expect(readFileSync(join(dir, 'launches'), 'utf8').trim()).toBe(`server-update 42 selected ${process.pid}`);
        await recoverServerUpdate(dir);
        expect(count('launches')).toBe(1);
        const pending = readPendingUpdate(dir)!;
        expect(pending.recoveryAttempts).toBe(1);
        writeUpdateJson(join(dir, 'server-update-pending.json'), {
            ...pending,
            id: 'exhausted',
            recoveryAttempts: 5,
            lastRecoveryAt: Date.now() - 60_000,
        });
        writeUpdateJson(join(dir, 'server-update.json'), {
            ...operation,
            id: 'exhausted',
            startedAt: Date.now() - 60_000,
        });
        await recoverServerUpdate(dir);
        expect(readUpdateOperation(dir)).toMatchObject({
            status: 'failed',
            detail: 'The server updater exhausted its recovery attempts',
        });
        expect(readPendingUpdate(dir)).toBeUndefined();
    } finally {
        if (previous === undefined) delete process.env.CLOWDY_SERVER_BACKGROUND;
        else process.env.CLOWDY_SERVER_BACKGROUND = previous;
    }
});

test('a worker interrupted during activation is not activated again over an uncertain installation', async () => {
    const operation = {
        id: 'activating',
        version: 42,
        status: 'running',
        phase: 'activating',
        startedAt: Date.now() - 60_000,
    };
    writeUpdateJson(join(dir, 'server-update.json'), operation);
    await recoverServerUpdate(dir);
    expect(readUpdateOperation(dir)).toMatchObject({
        id: 'activating',
        status: 'failed',
        detail: expect.stringContaining('Inspect the server'),
    });
    expect(count('downloads')).toBe(0);
    expect(count('backups')).toBe(0);
});

test('manual acceptance cannot overwrite an automatic request during preparation or waiting', async () => {
    const worker = start('auto');
    await phase('waiting-for-idle');
    const original = readUpdateOperation(dir)!;
    expect(await start('accept').exited).toBe(3);
    expect(readUpdateOperation(dir)?.id).toBe(original.id);
    expect(readPendingUpdate(dir)?.id).toBe(original.id);
    idle();
    expect(await worker.exited).toBe(0);
    expect(count('downloads')).toBe(1);
});

test('manual acceptance publishes a durable operation before launching its worker', async () => {
    expect(await start('accept').exited).toBe(0);
    expect(readUpdateOperation(dir)).toMatchObject({ id: 'another', status: 'running', phase: 'preparing' });
    expect(readPendingUpdate(dir)).toMatchObject({
        id: 'another',
        installedVersion: 41,
        automatic: false,
        attempts: 0,
    });
    expect(await start('accept').exited).toBe(3);
});

test('timer recovery never replays an interrupted activation', async () => {
    const worker = start();
    await phase('waiting-for-idle');
    worker.kill('SIGKILL');
    await worker.exited;
    await until(() => Bun.spawnSync(['flock', '-n', join(dir, '.server-update-worker.lock'), 'true']).exitCode === 0);
    writeUpdateJson(join(dir, 'server-update.json'), { ...readUpdateOperation(dir), phase: 'activating' });
    idle();
    expect(await start('auto').exited).toBe(0);
    expect(readUpdateOperation(dir)).toMatchObject({
        status: 'failed',
        detail: expect.stringContaining('Inspect the server'),
    });
    expect(count('backups')).toBe(0);
    expect(count('downloads')).toBe(1);
});

test('journal-first acceptance recovers its identity and start time when operation publication was interrupted', async () => {
    const worker = start();
    await phase('waiting-for-idle');
    worker.kill('SIGKILL');
    await worker.exited;
    await until(() => Bun.spawnSync(['flock', '-n', join(dir, '.server-update-worker.lock'), 'true']).exitCode === 0);
    const pending = readPendingUpdate(dir)!;
    rmSync(join(dir, 'server-update.json'));
    expect(readUpdateOperation(dir)).toMatchObject({
        id: pending.id,
        startedAt: pending.startedAt,
        status: 'running',
        phase: 'waiting-for-idle',
    });
    idle();
    expect(await start('auto').exited).toBe(0);
    expect(readUpdateOperation(dir)).toMatchObject({
        id: pending.id,
        startedAt: pending.startedAt,
        status: 'successful',
    });
    expect(count('downloads')).toBe(1);
});
