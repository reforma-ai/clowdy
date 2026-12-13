import { spawn } from 'node:child_process';
import { describe, expect, test } from 'vitest';

import { TUNNEL_HOLD_COMMAND } from './ssh';
import { leftoverTunnels, listProcesses, type ProcessEntry, sweepLeftoverTunnels } from './sweep';

const KNOWN = '/Users/me/Library/Application Support/Clowdy/remote/known_hosts';
const tunnel = (extra = '') =>
    `ssh -o BatchMode=yes -o UserKnownHostsFile="${KNOWN}" -o ExitOnForwardFailure=yes -N -T -L 127.0.0.1:51000:127.0.0.1:4310 -- build.example.com${extra}`;

describe('recognising a tunnel an earlier run left', () => {
    test('takes the tunnel of this app, by program, known hosts, -N and a loopback -L', () => {
        const processes: ProcessEntry[] = [
            { pid: 1, command: tunnel() },
            { pid: 2, command: `/usr/bin/${tunnel()}` },
            { pid: 3, command: `C:\\Windows\\System32\\OpenSSH\\${tunnel()}`.replace('ssh -o', 'ssh.exe -o') },
        ];

        expect(leftoverTunnels(processes, KNOWN).map(entry => entry.pid)).toEqual([1, 2, 3]);
    });

    test('recognises persisted ControlMaster mux processes only inside this app controlDir', () => {
        const controlDir = '/tmp/clowdy-ssh-501';
        const processes: ProcessEntry[] = [
            { pid: 4, command: `ssh: ${controlDir}/c-0123456789abcdef0123.sock [mux]` },
            { pid: 5, command: 'ssh: /tmp/other-app/c-0123456789abcdef0123.sock [mux]' },
            { pid: 6, command: `${tunnel().replace(' -N', '')} ${TUNNEL_HOLD_COMMAND}` },
        ];

        expect(leftoverTunnels(processes, KNOWN, controlDir).map(entry => entry.pid)).toEqual([4, 6]);
    });

    test.each([
        ['a discovery run, which has no -N', tunnel().replace(' -N', '')],
        ['a tunnel of another app folder', tunnel().replace(KNOWN, '/Users/me/other/known_hosts')],
        [
            'a forward that leaves the loopback',
            tunnel().replace('-L 127.0.0.1:51000:127.0.0.1:4310', '-L 0.0.0.0:51000:db:5432'),
        ],
        ['an editor with the known hosts open', `vim ${KNOWN} -N -L 127.0.0.1:1:127.0.0.1:2 x`],
        ['a program named like ssh', `mssh -N -L 127.0.0.1:1:127.0.0.1:2 ${KNOWN} x`],
        ['a shell that mentions it', `sh -c echo ssh ${KNOWN} -N`],
    ])('leaves alone %s', (_why, command) => {
        expect(leftoverTunnels([{ pid: 9, command }], KNOWN)).toEqual([]);
    });
});

describe('sweeping', () => {
    test('ends each tunnel it recognises, counts them, and goes on when one is already gone', async () => {
        const killed: number[] = [];
        const log: string[] = [];
        const ended = await sweepLeftoverTunnels(KNOWN, {
            list: async () => [
                { pid: 10, command: tunnel() },
                { pid: 11, command: 'node server.js' },
                { pid: 12, command: tunnel() },
            ],
            kill: pid => {
                if (pid === 10) throw new Error('ESRCH');

                killed.push(pid);
            },
            log: message => log.push(message),
        });

        expect(killed).toEqual([12]);
        expect(ended).toBe(1);
        expect(log).toEqual(['Ended 1 tunnel left by an earlier run']);
    });

    test('says nothing when there is nothing to end', async () => {
        const log: string[] = [];

        expect(await sweepLeftoverTunnels(KNOWN, { list: async () => [], log: message => log.push(message) })).toBe(0);
        expect(log).toEqual([]);
    });
});

describe.skipIf(process.platform === 'win32')('listing the processes of this computer', () => {
    test('lists a process with its pid and its whole command line', async () => {
        const child = spawn('sleep', ['31.5'], { stdio: 'ignore' });

        try {
            const listed = await listProcesses();

            expect(listed.find(entry => entry.pid === child.pid)?.command).toMatch(/sleep 31\.5$/);
        } finally {
            child.kill('SIGKILL');
        }
    });

    test('lists nothing on Windows, which has no ps', async () => {
        expect(await listProcesses('win32')).toEqual([]);
    });
});
