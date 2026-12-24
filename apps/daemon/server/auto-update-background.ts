import { join } from 'node:path';

/** Hosts without systemd check while the packaged background daemon is running. The upgrade can outlive its restart. */
export function startBackgroundUpdates(): void {
    const serverDir = process.env.CLOWDY_SERVER_DIR;
    if (process.platform !== 'linux' || process.env.CLOWDY_SERVER_BACKGROUND !== '1' || !serverDir) return;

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
