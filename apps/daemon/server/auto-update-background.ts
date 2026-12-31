import { join } from 'node:path';

import { installedReleaseSource } from './auto-update-setting';
import { readUpdateOperation, updaterIsAlive } from './server-update-pending';

/** Hosts without systemd check while the packaged background daemon is running. The upgrade can outlive its restart. */
export function startBackgroundUpdates(): void {
    const serverDir = process.env.CLOWDY_SERVER_DIR;
    if (process.platform !== 'linux' || !serverDir) return;
    // Recovery is independent of the opt-in policy. A manual request must survive daemon restarts too.
    const recover = () =>
        void recoverServerUpdate(serverDir).catch(error => console.error('Could not resume server update', error));
    recover();
    setInterval(recover, 15_000).unref();
    if (process.env.CLOWDY_SERVER_BACKGROUND !== '1') return;

    const check = async () => {
        try {
            const task = Bun.spawn(
                [join(serverDir, 'current/bin/clowdy-server'), 'auto-update', 'check', String(process.pid)],
                {
                    stdin: 'ignore',
                    stdout: 'inherit',
                    stderr: 'inherit',
                    detached: true,
                }
            );
            task.unref();
            await task.exited;
        } catch (error) {
            console.error('Clowdy could not start the server update check', error);
        }
        queue(60);
    };
    const queue = (minutes: number) => setTimeout(check, (minutes + Math.random() * 10) * 60_000).unref();
    queue(5);
}

/** A separate systemd unit survives stopping the daemon's cgroup during installation. */
export function launchServerUpdate(serverDir: string, version: number, id: string) {
    const command = [
        join(serverDir, 'current/bin/clowdy-server'),
        'server-update',
        String(version),
        id,
        String(process.pid),
    ];
    const managed = process.env.CLOWDY_SERVER_BACKGROUND !== '1';
    const argv = managed
        ? [
              'systemd-run',
              '--user',
              '--collect',
              '--quiet',
              `--unit=clowdy-server-update-${id}`,
              '--setenv',
              `CLOWDY_SERVER_DIR=${serverDir}`,
              ...(process.env.CLOWDY_SERVER_ENV_FILE
                  ? ['--setenv', `CLOWDY_SERVER_ENV_FILE=${process.env.CLOWDY_SERVER_ENV_FILE}`]
                  : []),
              '--',
              ...command,
          ]
        : command;
    const task = Bun.spawn(argv, {
        stdin: 'ignore',
        stdout: 'ignore',
        stderr: 'ignore',
        detached: true,
        env: process.env,
    });
    task.unref();
    return task;
}

/** Claim recovery under the worker lock and persist its budget before launching, including failed launchers. */
export async function recoverServerUpdate(serverDir: string): Promise<void> {
    if (!(await installedReleaseSource(serverDir))) return;
    const operation = readUpdateOperation(serverDir);
    if (!operation || operation.status !== 'running' || updaterIsAlive(operation)) return;
    if (Date.now() - operation.startedAt < 15_000) return;
    const claim = Bun.spawn([join(serverDir, 'current/bin/clowdy-server'), 'server-update-recover', operation.id], {
        stdin: 'ignore',
        stdout: 'ignore',
        stderr: 'ignore',
        env: process.env,
    });
    if ((await claim.exited) !== 0) return;
    const task = launchServerUpdate(serverDir, operation.version, operation.id);
    void task.exited.catch(error => console.error('Could not resume server update', error));
}
