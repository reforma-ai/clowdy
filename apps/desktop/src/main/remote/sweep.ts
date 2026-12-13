import { execFile } from 'node:child_process';

import { TUNNEL_HOLD_COMMAND } from './ssh';

export interface ProcessEntry {
    pid: number;
    command: string;
}

/**
 * The tunnels an earlier run of this app left behind: it was killed or crashed before it could end its `ssh -N` (a child of
 * the app survives it), and the forward to the daemon would stay up with no one to supervise it. They are recognised by
 * their command line, which holds this app's own `known_hosts` path and one `-L` from a loopback port to a loopback port.
 */
export function leftoverTunnels(
    processes: readonly ProcessEntry[],
    knownHosts: string,
    controlDir?: string
): ProcessEntry[] {
    return processes.filter(
        ({ command }) =>
            (/^(\S*[\\/])?ssh(\.exe)?\s/.test(command) &&
                command.includes(knownHosts) &&
                (/ -N /.test(command) || command.includes(TUNNEL_HOLD_COMMAND)) &&
                / -L 127\.0\.0\.1:\d+:127\.0\.0\.1:\d+ /.test(command)) ||
            (Boolean(controlDir) &&
                command.startsWith('ssh: ') &&
                command.includes(controlDir as string) &&
                command.endsWith('[mux]'))
    );
}

/** Every process with its command line, from `ps`. Windows has no `ps`: nothing is listed there. */
export function listProcesses(platform: NodeJS.Platform = process.platform): Promise<ProcessEntry[]> {
    if (platform === 'win32') return Promise.resolve([]);

    return new Promise(resolve => {
        execFile('ps', ['-axww', '-o', 'pid=,command='], { maxBuffer: 32 * 1024 * 1024 }, (error, stdout) => {
            if (error) {
                resolve([]);

                return;
            }

            resolve(
                stdout.split('\n').flatMap(line => {
                    const match = /^\s*(\d+)\s+(.*)$/.exec(line);

                    return match ? [{ pid: Number(match[1]), command: match[2] }] : [];
                })
            );
        });
    });
}

export interface SweepOptions {
    controlDir?: string;
    list?: () => Promise<ProcessEntry[]>;
    kill?: (pid: number) => void;
    log?: (message: string) => void;
}

/**
 * Ends the tunnels an earlier run left behind. Only for the one instance that owns `knownHosts`' folder (the app holds the single
 * instance lock): a second owner would end the first one's tunnel. Resolves with how many it ended.
 */
export async function sweepLeftoverTunnels(
    knownHosts: string,
    { controlDir, list = listProcesses, kill = pid => process.kill(pid, 'SIGTERM'), log }: SweepOptions = {}
): Promise<number> {
    let ended = 0;

    for (const { pid } of leftoverTunnels(await list(), knownHosts, controlDir)) {
        try {
            kill(pid);
            ended++;
        } catch {
            // Already gone, or not ours to end.
        }
    }

    if (ended > 0) log?.(`Ended ${ended} tunnel${ended === 1 ? '' : 's'} left by an earlier run`);

    return ended;
}
