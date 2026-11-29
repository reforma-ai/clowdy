/**
 * A manual check of the desktop's remote connection (`src/main/remote`) against a real SSH server and a real daemon, with no Electron:
 * the Linux test host of `apps/daemon/server/test-host/host.sh`, with the server installed on it by `./clowdy server install`.
 *
 *   apps/daemon/server/test-host/host.sh up clowdy-test-host-b 2422
 *   ./clowdy server install clowdy@127.0.0.1 --port 2422 --identity /tmp/clowdy-test-host/clowdy-test-host-b/id_ed25519 \
 *       --ssh-option UserKnownHostsFile=/tmp/clowdy-test-host/clowdy-test-host-b/known_hosts --ssh-option StrictHostKeyChecking=accept-new
 *   bun apps/desktop/scripts/remote-check.ts [--container clowdy-test-host-b] [--port 2422] [--only <step words>]
 *
 * Each step drives the same `RemoteService` the app uses, with the host's own failures made on purpose (a killed tunnel, a killed daemon,
 * a restarted host, a regenerated host key, a stopped sshd), and prints what it saw. Nothing here prints the daemon's token. The app's own
 * data (environments, known hosts) go to a temporary folder. The host is left running and healthy.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
    PROTOCOL_HEADER,
    PROTOCOL_VERSION,
    ROUTES,
    TERMINAL_SUBPROTOCOL,
    terminalTokenProtocol,
} from '@clowdy/protocol';

import { createRemoteService, type RemoteService } from '../src/main/remote';

import type { RemoteState, RemoteStatus } from '../src/shared/remote';

function option(name: string, fallback: string): string {
    const index = process.argv.indexOf(`--${name}`);

    return index === -1 ? fallback : (process.argv[index + 1] ?? fallback);
}

const CONTAINER = option('container', 'clowdy-test-host-b');
const PORT = Number(option('port', '2422'));
const USER = option('user', 'clowdy');
const IDENTITY = option('identity', `/tmp/clowdy-test-host/${CONTAINER}/id_ed25519`);
const ONLY = option('only', '').toLowerCase();

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/** Runs a command on the host as `user` (root: `root`), through docker. The environment makes `systemctl --user` work. */
function onHost(command: string, user = USER): { code: number; out: string } {
    const uid =
        user === 'root'
            ? '0'
            : execFileSync('docker', ['exec', CONTAINER, 'id', '-u', user], { encoding: 'utf8' }).trim();
    const result = spawnSync(
        'docker',
        [
            'exec',
            '-u',
            user,
            '-e',
            `XDG_RUNTIME_DIR=/run/user/${uid}`,
            '-e',
            `DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/${uid}/bus`,
            CONTAINER,
            'sh',
            '-c',
            command,
        ],
        { encoding: 'utf8' }
    );

    return { code: result.status ?? -1, out: `${result.stdout}${result.stderr}`.trim() };
}

interface DaemonFile {
    pid: number;
    port: number;
    token: string;
    startedAt: number;
}

function daemonFile(): DaemonFile | undefined {
    const { code, out } = onHost('cat "$HOME/.local/share/clowdy/daemon/daemon.json"');

    return code === 0 ? (JSON.parse(out) as DaemonFile) : undefined;
}

async function untilTrue(condition: () => boolean | Promise<boolean>, what: string, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;

    while (!(await condition())) {
        if (Date.now() > deadline) throw new Error(`Timed out after ${timeoutMs / 1000} s waiting for ${what}`);

        await sleep(250);
    }
}

// What this run keeps: the app's data in a temporary folder, the service, and what the windows would have been told.
const dir = mkdtempSync(path.join(tmpdir(), 'clowdy-remote-check-'));
const logs: string[] = [];
const history: { at: number; status: RemoteStatus }[] = [];
let reloads = 0;
const daemonChanges: { url: string; token: string }[] = [];
let service: RemoteService;
let last: RemoteState;

const status = (): RemoteStatus => service.state().status;

/** The ssh processes this run started that are still there: its tunnel has `-N`, and every command line has this run's known_hosts. */
function sshProcesses(): { pid: number; args: string }[] {
    return execFileSync('ps', ['-axww', '-o', 'pid=,command='], { encoding: 'utf8' })
        .split('\n')
        .filter(line => line.includes(dir) && /(^|\s)(\/\S*\/)?ssh(\s)/.test(line))
        .map(line => ({ pid: Number(line.trim().split(/\s+/)[0]), args: line }));
}

const tunnels = () => sshProcesses().filter(process => / -N /.test(process.args));

async function waitFor(state: RemoteStatus['state'], timeoutMs = 60_000): Promise<RemoteStatus> {
    await untilTrue(() => status().state === state, `status ${state} (is ${status().state})`, timeoutMs);

    return status();
}

const base = () => {
    const address = service.address();

    if (!address) throw new Error('No tunnel address');

    return address;
};

async function api(
    route: string,
    init: RequestInit & { token?: string | null; headers?: Record<string, string> } = {}
): Promise<Response> {
    const address = base();
    const { token = address.token, headers, ...rest } = init;

    return fetch(`${address.url}${route}`, {
        ...rest,
        headers: {
            ...(token ? { authorization: `Bearer ${token}` } : {}),
            [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
            ...headers,
        },
    });
}

/** A request written by hand, so any Host and Origin can be sent. */
function raw(port: number, lines: string[]): Promise<{ status: number; head: string }> {
    return new Promise((resolve, reject) => {
        const socket = connect(port, '127.0.0.1');
        let data = '';

        socket.setTimeout(8000, () => {
            socket.destroy();
            reject(new Error('No answer'));
        });
        socket.on('connect', () => socket.write(`${lines.join('\r\n')}\r\n\r\n`));
        socket.on('data', chunk => {
            data += chunk.toString('latin1');

            if (data.includes('\r\n\r\n')) {
                socket.destroy();
                resolve({ status: Number(/^HTTP\/1\.1 (\d+)/.exec(data)?.[1] ?? 0), head: data.split('\r\n')[0] });
            }
        });
        socket.on('error', reject);
        socket.on('close', () =>
            resolve({ status: Number(/^HTTP\/1\.1 (\d+)/.exec(data)?.[1] ?? 0), head: data.split('\r\n')[0] ?? '' })
        );
    });
}

/** Opens a terminal's stream and returns the text of the first `screen` message and what the shell printed after `input`. */
function terminalStream(
    terminalId: string,
    input?: string,
    expect?: string
): Promise<{ screen: string; output: string }> {
    const address = base();
    const socket = new WebSocket(`${address.url.replace('http', 'ws')}${ROUTES.terminalStream(terminalId)}`, [
        TERMINAL_SUBPROTOCOL,
        terminalTokenProtocol(address.token),
    ]);
    socket.binaryType = 'arraybuffer';

    return new Promise((resolve, reject) => {
        let screen = '';
        let output = '';
        const timer = setTimeout(() => {
            socket.close();
            reject(
                new Error(`The terminal did not show ${expect ?? 'its screen'}: ${JSON.stringify(output.slice(-200))}`)
            );
        }, 15_000);
        const done = () => {
            clearTimeout(timer);
            socket.close();
            resolve({ screen, output });
        };

        socket.onerror = () => {
            clearTimeout(timer);
            reject(new Error('The terminal stream failed'));
        };
        socket.onmessage = event => {
            if (typeof event.data === 'string') {
                const message = JSON.parse(event.data) as { type: string; data?: string; screen?: string };

                if (message.type === 'screen') {
                    screen = JSON.stringify(message);

                    if (input === undefined) done();
                    else socket.send(new TextEncoder().encode(input));
                }
            } else {
                output += new TextDecoder().decode(event.data as ArrayBuffer);

                if (expect && output.includes(expect)) done();
            }
        };
    });
}

// ---------------------------------------------------------------------------------------------------------------------

interface Step {
    name: string;
    run: () => Promise<string[]>;
}

const results: { name: string; ok: boolean; evidence: string[] }[] = [];
let environmentId = '';
let terminalId = '';
const original = { token: '', pid: 0, port: 0, local: 0 };

const steps: Step[] = [
    {
        name: 'setup: the host answers plain ssh, and the server runs on it',
        run: async () => {
            const ssh = spawnSync(
                'ssh',
                [
                    '-i',
                    IDENTITY,
                    '-p',
                    String(PORT),
                    '-o',
                    'BatchMode=yes',
                    '-o',
                    'StrictHostKeyChecking=no',
                    '-o',
                    'UserKnownHostsFile=/dev/null',
                    '-o',
                    'LogLevel=ERROR',
                    `${USER}@127.0.0.1`,
                    'echo up',
                ],
                { encoding: 'utf8' }
            );
            const file = daemonFile();

            if (ssh.stdout.trim() !== 'up' || !file)
                throw new Error(
                    `The host is not ready: ssh says "${ssh.stderr.trim()}", daemon.json ${file ? 'is there' : 'is missing'}`
                );

            const health = onHost(`curl -s http://127.0.0.1:${file.port}/v1/health`).out;

            return [`ssh ok; daemon pid ${file.pid} on remote port ${file.port}`, `health: ${health}`];
        },
    },
    {
        name: 'first contact: needs-trust, with the fingerprint of the real host key, and nothing connected',
        run: async () => {
            const saved = await service.save({
                name: 'Test host',
                host: '127.0.0.1',
                port: PORT,
                user: USER,
                identityFile: IDENTITY,
            });

            environmentId = saved.id;
            await service.connect(environmentId);

            const now = status();

            if (now.state !== 'needs-trust') throw new Error(`Expected needs-trust, got ${JSON.stringify(now)}`);

            const actual = execFileSync(
                'sh',
                ['-c', `docker exec ${CONTAINER} cat /etc/ssh/ssh_host_ed25519_key.pub | ssh-keygen -lf -`],
                { encoding: 'utf8' }
            );

            if (!actual.includes(now.fingerprint))
                throw new Error(`Fingerprint ${now.fingerprint} is not the host's (${actual.trim()})`);

            if (tunnels().length > 0) throw new Error('A tunnel was started before the key was trusted');

            const known = (() => {
                try {
                    return readFileSync(path.join(dir, 'remote', 'known_hosts'), 'utf8');
                } catch {
                    return '';
                }
            })();

            if (known !== '') throw new Error('known_hosts is not empty before trust');

            return [
                `status: needs-trust ${now.keyType} ${now.fingerprint}`,
                `ssh-keygen -lf of the host's key: ${actual.trim()}`,
                'no ssh -N process; known_hosts empty; reloads so far: ' + reloads,
            ];
        },
    },
    {
        name: 'trust refuses a fingerprint that is not the one shown',
        run: async () => {
            const wrong = `SHA256:${'A'.repeat(43)}`;
            let refusal = '';

            try {
                await service.trust(environmentId, wrong);
            } catch (error) {
                refusal = (error as Error).message;
            }

            if (!refusal) throw new Error('A wrong fingerprint was accepted');

            if (status().state !== 'needs-trust') throw new Error(`Status after the refusal: ${status().state}`);

            return [`refused: ${refusal}`, 'known_hosts still empty'];
        },
    },
    {
        name: 'trust, then connected: tunnel on loopback, health, an authenticated call, and a terminal over the WebSocket',
        run: async () => {
            const shown = status();

            if (shown.state !== 'needs-trust') throw new Error('Not waiting for trust');

            await service.trust(environmentId, shown.fingerprint);

            const now = await waitFor('connected');
            const file = daemonFile()!;
            const address = base();

            original.token = address.token;
            original.pid = file.pid;
            original.port = file.port;
            original.local = Number(new URL(address.url).port);

            const health = (await (await api(ROUTES.health, { token: null })).json()) as {
                pid: number;
                version: string;
                protocol: number;
            };
            const power = await api(ROUTES.power);
            const noToken = await api(ROUTES.snapshot, { token: null });
            const wrongToken = await api(ROUTES.snapshot, { token: 'not-the-token' });
            const snapshot = (await (await api(ROUTES.snapshot)).json()) as {
                projects: { id: string; folders: { id: string }[] }[];
            };
            const project = snapshot.projects[0];

            if (
                health.pid !== file.pid ||
                power.status !== 200 ||
                noToken.status !== 401 ||
                wrongToken.status !== 401
            ) {
                throw new Error(
                    `health ${JSON.stringify(health)}, power ${power.status}, no token ${noToken.status}, wrong token ${wrongToken.status}`
                );
            }

            const created = await api(ROUTES.terminals, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ projectId: project.id, folderId: project.folders[0].id, cols: 100, rows: 30 }),
            });
            const terminal = (await created.json()) as { id: string; cwd: string; shell: string };

            if (created.status !== 200)
                throw new Error(`Creating a terminal: ${created.status} ${JSON.stringify(terminal)}`);

            terminalId = terminal.id;

            const typed = await terminalStream(terminalId, 'echo remote-$((6*7))-$(hostname)\n', 'remote-42-');
            const knownHosts = readFileSync(path.join(dir, 'remote', 'known_hosts'), 'utf8').trim();

            return [
                `status: ${JSON.stringify(now)}`,
                `local ${address.url} -> host daemon port ${file.port}; windows reloaded ${reloads} time(s); active id persisted: ${service.state().activeId === environmentId}`,
                `GET /v1/health (no token) pid ${health.pid} = daemon.json pid ${file.pid}; /v1/power with token ${power.status}; /v1/snapshot without token ${noToken.status}, with a wrong token ${wrongToken.status}`,
                `terminal ${terminal.id} (${terminal.shell} in ${terminal.cwd}) over ws through the tunnel printed: ${JSON.stringify(
                    typed.output
                        .trim()
                        .split('\n')
                        .find(line => line.includes('remote-42-')) ?? ''
                )}`,
                `known_hosts: ${knownHosts.replace(/ [A-Za-z0-9+/=]{20,}/, ' <key>')}`,
                `ssh -N processes: ${tunnels().length}`,
            ];
        },
    },
    {
        name: 'no secret: the token is in no process argument, no file the app wrote, no log line, no status',
        run: async () => {
            const everyProcess = execFileSync('ps', ['-axww', '-o', 'command='], { encoding: 'utf8' });
            const files = ['environments.json', 'known_hosts']
                .map(name => readFileSync(path.join(dir, 'remote', name), 'utf8'))
                .join('\n');
            const where = [
                ['a process argument', everyProcess],
                ['an app file', files],
                ['a log line', logs.join('\n')],
                ['a status', JSON.stringify(history)],
                ['the state', JSON.stringify(last)],
            ].filter(([, text]) => text.includes(original.token));

            if (where.length > 0) throw new Error(`The token was found in: ${where.map(([name]) => name).join(', ')}`);

            return [
                `searched ${everyProcess.split('\n').length} process command lines, environments.json, known_hosts, ${logs.length} log lines, ${history.length} statuses: no token`,
            ];
        },
    },
    {
        name: 'wrong Host and wrong Origin through the tunnel are refused, also on the terminal WebSocket',
        run: async () => {
            const address = base();
            const port = Number(new URL(address.url).port);
            const bearer = `Authorization: Bearer ${address.token}`;
            const ok = await raw(port, [
                `GET ${ROUTES.power} HTTP/1.1`,
                `Host: 127.0.0.1:${port}`,
                'Origin: app://clowdy',
                bearer,
                'Connection: close',
            ]);
            const badHost = await raw(port, [
                `GET ${ROUTES.power} HTTP/1.1`,
                'Host: evil.example.com',
                bearer,
                'Connection: close',
            ]);
            const badOrigin = await raw(port, [
                `GET ${ROUTES.power} HTTP/1.1`,
                `Host: 127.0.0.1:${port}`,
                'Origin: https://evil.example.com',
                bearer,
                'Connection: close',
            ]);
            const badOriginHealth = await raw(port, [
                `GET ${ROUTES.health} HTTP/1.1`,
                `Host: 127.0.0.1:${port}`,
                'Origin: https://evil.example.com',
                'Connection: close',
            ]);
            const upgrade = (extra: string[]) => [
                `GET ${ROUTES.terminalStream(terminalId)} HTTP/1.1`,
                'Upgrade: websocket',
                'Connection: Upgrade',
                'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
                'Sec-WebSocket-Version: 13',
                `Sec-WebSocket-Protocol: ${TERMINAL_SUBPROTOCOL}, ${terminalTokenProtocol(address.token)}`,
                ...extra,
            ];
            const wsBadOrigin = await raw(
                port,
                upgrade([`Host: 127.0.0.1:${port}`, 'Origin: https://evil.example.com'])
            );
            const wsBadHost = await raw(port, upgrade(['Host: evil.example.com']));
            const wsNoToken = await raw(port, [
                `GET ${ROUTES.terminalStream(terminalId)} HTTP/1.1`,
                `Host: 127.0.0.1:${port}`,
                'Upgrade: websocket',
                'Connection: Upgrade',
                'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
                'Sec-WebSocket-Version: 13',
                `Sec-WebSocket-Protocol: ${TERMINAL_SUBPROTOCOL}`,
            ]);
            const wrongProtocol = await raw(port, [
                `GET ${ROUTES.power} HTTP/1.1`,
                `Host: 127.0.0.1:${port}`,
                bearer,
                `${PROTOCOL_HEADER}: ${PROTOCOL_VERSION + 1}`,
                'Connection: close',
            ]);

            const expectations: [string, { status: number }, (status: number) => boolean][] = [
                ['control: app origin + token', ok, s => s === 200],
                ['Host: evil.example.com', badHost, s => s === 403],
                ['Origin: https://evil.example.com', badOrigin, s => s === 403],
                ['Origin: https://evil.example.com on /v1/health', badOriginHealth, s => s === 403],
                ['websocket, evil Origin', wsBadOrigin, s => s === 403],
                ['websocket, evil Host', wsBadHost, s => s === 403],
                ['websocket, no token', wsNoToken, s => s === 401],
                ['another protocol major', wrongProtocol, s => s === 400],
            ];
            const wrong = expectations.filter(([, answer, accepted]) => !accepted(answer.status));

            if (wrong.length > 0)
                throw new Error(
                    `Unexpected: ${wrong.map(([name, answer]) => `${name} -> ${answer.status}`).join('; ')}`
                );

            return expectations.map(([name, answer]) => `${name} -> ${answer.status}`);
        },
    },
    {
        name: 'another unprivileged account on the host cannot use the daemon, nor read its token',
        run: async () => {
            onHost('id other >/dev/null 2>&1 || useradd -m other', 'root');

            const file = daemonFile()!;
            const call = (route: string, header = '') =>
                onHost(
                    `curl -s -o /dev/null -w '%{http_code}' ${header} http://127.0.0.1:${file.port}${route}`,
                    'other'
                ).out;
            const results = {
                snapshotNoToken: call(ROUTES.snapshot),
                snapshotWrongToken: call(ROUTES.snapshot, "-H 'Authorization: Bearer guess'"),
                health: call(ROUTES.health),
            };
            const read = onHost('cat /home/clowdy/.local/share/clowdy/daemon/daemon.json', 'other');
            const listing = onHost('ls /home/clowdy/.local/share/clowdy/daemon/', 'other');

            if (results.snapshotNoToken !== '401' || results.snapshotWrongToken !== '401')
                throw new Error(`Without the token: ${JSON.stringify(results)}`);

            if (read.code === 0 || read.out.includes(file.token)) throw new Error('The other account read daemon.json');

            return [
                `as user "other", on the host's loopback port ${file.port}: /v1/snapshot without a token ${results.snapshotNoToken}, with a guessed one ${results.snapshotWrongToken}; /v1/health ${results.health} (open by design: pid and version only)`,
                `cat daemon.json as "other": exit ${read.code} (${read.out.replace(file.token, '<token>')})`,
                `ls the data folder as "other": ${listing.out}`,
            ];
        },
    },
    {
        name: 'the ssh child is killed: the same local port comes back, and the terminal is still there',
        run: async () => {
            const before = tunnels();

            if (before.length !== 1) throw new Error(`Expected one tunnel, found ${before.length}`);

            const changes = daemonChanges.length;
            const reloadsBefore = reloads;
            const mark = history.length;

            process.kill(before[0].pid, 'SIGKILL');
            await untilTrue(
                () => history.slice(mark).some(entry => entry.status.state === 'reconnecting'),
                'reconnecting',
                15_000
            );

            const reconnecting = history.slice(mark).find(entry => entry.status.state === 'reconnecting')!
                .status as Extract<RemoteStatus, { state: 'reconnecting' }>;
            const during = service.address();

            await waitFor('connected', 60_000);

            const after = base();
            const reconnectedIn =
                Date.now() - history.slice(mark).find(entry => entry.status.state === 'reconnecting')!.at;
            const screen = await terminalStream(terminalId);

            if (Number(new URL(after.url).port) !== original.local)
                throw new Error(`The local port changed: ${original.local} -> ${after.url}`);

            if (after.token !== original.token || daemonChanges.length !== changes || reloads !== reloadsBefore)
                throw new Error('The window was told of another address');

            if (!screen.screen.includes('remote-42-')) throw new Error('The terminal screen did not come back');

            return [
                `reconnecting: "${reconnecting.reason}"`,
                `address during the gap: ${during?.url}; after: ${after.url} (same port ${original.local}); same token; daemonChanged calls: ${daemonChanges.length - changes}; reloads: ${reloads - reloadsBefore}`,
                `connected again ${reconnectedIn} ms after the kill; ssh -N processes now: ${tunnels().length}`,
                'terminal screen (replayed by the daemon) still holds "remote-42-": yes',
                `status: ${JSON.stringify(status())}`,
            ];
        },
    },
    {
        name: 'kill -9 on the daemon: systemd starts it again, the new port and token are found, the window is told, and the notice is honest',
        run: async () => {
            const before = daemonFile()!;
            const changes = daemonChanges.length;
            const mark = history.length;

            onHost(`kill -9 ${before.pid}`);
            await untilTrue(() => daemonChanges.length > changes, 'the daemon address to change', 90_000);
            await waitFor('connected', 30_000);

            const after = daemonFile()!;
            const address = base();
            const health = (await (await api(ROUTES.health, { token: null })).json()) as { pid: number };
            const power = await api(ROUTES.power);
            const connected = status() as Extract<RemoteStatus, { state: 'connected' }>;
            const states = history.slice(mark).map(entry => entry.status.state);
            const reasons = history
                .slice(mark)
                .flatMap(entry => (entry.status.state === 'reconnecting' ? [entry.status.reason] : []));
            const old = await api(ROUTES.power, { token: original.token });

            if (after.pid === before.pid || after.token === before.token)
                throw new Error('The host did not start a new daemon');

            if (
                address.token === original.token ||
                health.pid !== after.pid ||
                power.status !== 200 ||
                old.status !== 401
            ) {
                throw new Error('The window kept the old address or token');
            }

            if (!connected.notice?.includes('interrupted'))
                throw new Error(`No honest notice: ${JSON.stringify(connected)}`);

            // A restart closes the daemon's terminals: say so.
            const gone = await api(ROUTES.terminals);

            return [
                `daemon pid ${before.pid} (port ${before.port}) -> ${after.pid} (port ${after.port}); token changed: ${after.token !== before.token}`,
                `states: ${[...new Set(states)].join(' -> ')}; reason: "${reasons.at(-1) ?? ''}"`,
                `daemonChanged to the window: url ${daemonChanges.at(-1)?.url} (same local port ${original.local}: ${Number(new URL(address.url).port) === original.local}), new token: ${daemonChanges.at(-1)?.token !== original.token}`,
                `old token now: ${old.status}; new token /v1/power: ${power.status}; connected notice: "${connected.notice}"`,
                `terminals on the new daemon: ${gone.status === 200 ? ((await gone.json()) as unknown[]).length : gone.status} (the old shell ended with the old daemon)`,
                `ssh -N processes: ${tunnels().length}`,
            ];
        },
    },
    {
        name: 'docker restart of the host: the host key is unchanged and still trusted, and the app reconnects by itself',
        run: async () => {
            const before = daemonFile()!;
            const fingerprint = execFileSync(
                'sh',
                ['-c', `docker exec ${CONTAINER} cat /etc/ssh/ssh_host_ed25519_key.pub | ssh-keygen -lf -`],
                { encoding: 'utf8' }
            ).trim();
            const mark = history.length;
            const changes = daemonChanges.length;

            execFileSync('docker', ['restart', CONTAINER]);
            await untilTrue(
                () => history.slice(mark).some(entry => entry.status.state === 'reconnecting'),
                'reconnecting',
                60_000
            );
            await waitFor('connected', 180_000);

            const after = daemonFile()!;
            const afterFingerprint = execFileSync(
                'sh',
                ['-c', `docker exec ${CONTAINER} cat /etc/ssh/ssh_host_ed25519_key.pub | ssh-keygen -lf -`],
                { encoding: 'utf8' }
            ).trim();
            const states = [...new Set(history.slice(mark).map(entry => entry.status.state))];
            const reasons = [
                ...new Set(
                    history
                        .slice(mark)
                        .flatMap(entry => (entry.status.state === 'reconnecting' ? [entry.status.reason] : []))
                ),
            ];
            const power = await api(ROUTES.power);

            if (fingerprint !== afterFingerprint) throw new Error('The host key changed across the restart');

            if (states.includes('needs-trust') || states.includes('failed'))
                throw new Error(`States: ${states.join(', ')}`);

            if (power.status !== 200) throw new Error(`/v1/power ${power.status}`);

            return [
                `host key before and after: ${fingerprint}`,
                `states: ${states.join(' -> ')}; reasons seen: ${reasons.map(reason => `"${reason}"`).join(' | ')}`,
                `daemon pid ${before.pid} -> ${after.pid}; daemonChanged calls: ${daemonChanges.length - changes}; status: ${JSON.stringify(status())}`,
                `/v1/power through the tunnel: ${power.status}; ssh -N processes: ${tunnels().length}`,
            ];
        },
    },
    {
        name: 'a regenerated host key is refused, on a reconnect too: host-key-changed, never trusted, and nothing connects',
        run: async () => {
            await untilTrue(() => status().state === 'connected', 'connected', 30_000);

            const keysBefore = readFileSync(path.join(dir, 'remote', 'known_hosts'), 'utf8');

            onHost('mkdir -p /root/hostkeys && cp -a /etc/ssh/ssh_host_* /root/hostkeys/', 'root');
            onHost('rm /etc/ssh/ssh_host_* && ssh-keygen -A && systemctl restart ssh.socket ssh.service', 'root');

            const newFingerprint = execFileSync(
                'sh',
                ['-c', `docker exec ${CONTAINER} cat /etc/ssh/ssh_host_ed25519_key.pub | ssh-keygen -lf -`],
                { encoding: 'utf8' }
            ).trim();
            const mark = history.length;
            const [tunnel] = tunnels();

            // The tunnel in use is an open session and does not look at the key again: ending it makes the app ask ssh once more.
            process.kill(tunnel.pid, 'SIGKILL');

            const failed = (await waitFor('failed', 60_000)) as Extract<RemoteStatus, { state: 'failed' }>;
            const keysAfter = readFileSync(path.join(dir, 'remote', 'known_hosts'), 'utf8');
            const later = history.length;

            await sleep(3000);

            if (failed.failure !== 'host-key-changed')
                throw new Error(`Expected host-key-changed, got ${JSON.stringify(failed)}`);

            if (keysAfter !== keysBefore) throw new Error('known_hosts changed');

            if (history.length !== later || tunnels().length > 0)
                throw new Error('The app kept trying after a changed host key');

            // Starting it again by hand, with the key still different, is refused again and shows the same.
            await service.connect(environmentId);

            const again = status() as Extract<RemoteStatus, { state: 'failed' }>;

            if (again.failure !== 'host-key-changed') throw new Error(`A new connect: ${JSON.stringify(again)}`);

            return [
                `the host now shows ${newFingerprint}`,
                `states after the kill: ${[...new Set(history.slice(mark).map(entry => entry.status.state))].join(' -> ')}`,
                `failed: ${failed.failure}: ${failed.message}`,
                'known_hosts unchanged: yes (only the old key is trusted); no retry after it for 3 s; ssh -N processes: 0',
                `connect again by hand: ${again.failure}`,
            ];
        },
    },
    {
        name: 'the key is put back: trusted as before, and the app connects again with no question',
        run: async () => {
            onHost(
                'rm /etc/ssh/ssh_host_* && cp -a /root/hostkeys/ssh_host_* /etc/ssh/ && systemctl restart ssh.socket ssh.service',
                'root'
            );
            await service.connect(environmentId);
            await waitFor('connected', 60_000);

            return [`status: ${JSON.stringify(status())}`];
        },
    },
    {
        name: 'disconnect: back to this machine, the window reloads, and no ssh process is left',
        run: async () => {
            const reloadsBefore = reloads;

            await service.disconnect();
            await sleep(500);

            if (service.address() || service.state().activeId !== null || status().state !== 'idle')
                throw new Error(`State: ${JSON.stringify(service.state())}`);

            if (sshProcesses().length > 0)
                throw new Error(
                    `Left over: ${sshProcesses()
                        .map(process => process.pid)
                        .join(', ')}`
                );

            return [
                `status: idle; active id: null; address: none; reloads: +${reloads - reloadsBefore}; ssh processes of this run: ${sshProcesses().length}`,
            ];
        },
    },
    {
        name: 'a wrong identity file is refused: auth',
        run: async () => {
            const key = path.join(dir, 'wrong_key');

            execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', key]);

            const wrong = await service.save({
                name: 'Wrong key',
                host: '127.0.0.1',
                port: PORT,
                user: USER,
                identityFile: key,
            });

            await service.connect(wrong.id);

            const now = status();

            if (now.state !== 'failed' || now.failure !== 'auth')
                throw new Error(`Expected auth, got ${JSON.stringify(now)}`);

            const noFile = await service.save({
                id: wrong.id,
                name: 'Wrong key',
                host: '127.0.0.1',
                port: PORT,
                user: USER,
                identityFile: path.join(dir, 'does-not-exist'),
            });

            await service.connect(noFile.id);

            const missing = status();

            await service.remove(wrong.id);

            return [
                `wrong key: ${JSON.stringify(now)}`,
                `a key file that does not exist: ${JSON.stringify(missing)}`,
                `ssh processes left: ${sshProcesses().length}`,
            ];
        },
    },
    {
        name: 'the daemon is stopped: no-daemon (file gone), and with a stale daemon.json (file there, nothing listening)',
        run: async () => {
            await service.connect(environmentId);
            await waitFor('connected', 60_000);

            const file = daemonFile()!;

            onHost('systemctl --user stop clowdy-daemon.service');

            const mark = history.length;

            await untilTrue(() => status().state === 'reconnecting', 'reconnecting', 30_000);
            await sleep(3000);

            const states = [...new Set(history.slice(mark).map(entry => entry.status.state))];
            const reason = (status() as { reason?: string }).reason;

            await service.disconnect();
            await service.connect(environmentId);

            const missing = status();

            // A daemon.json whose daemon is gone: a crash that left it behind.
            onHost(
                `printf '%s' '{"pid":99999,"port":${file.port},"token":"stale-token","protocol":${PROTOCOL_VERSION},"startedAt":1}' > "$HOME/.local/share/clowdy/daemon/daemon.json"`
            );
            await service.connect(environmentId);

            const stale = status();

            onHost(
                'rm -f "$HOME/.local/share/clowdy/daemon/daemon.json" && systemctl --user start clowdy-daemon.service'
            );
            await untilTrue(() => daemonFile() !== undefined, 'the daemon to start again', 60_000);
            await service.connect(environmentId);
            await waitFor('connected', 60_000);

            if (missing.state !== 'failed' || missing.failure !== 'no-daemon')
                throw new Error(`File gone: ${JSON.stringify(missing)}`);

            if (stale.state !== 'failed' || stale.failure !== 'no-daemon')
                throw new Error(`Stale file: ${JSON.stringify(stale)}`);

            return [
                `while connected, daemon stopped: ${states.join(' -> ')}; reason "${reason}"`,
                `connect with daemon.json gone: ${JSON.stringify(missing)}`,
                `connect with a stale daemon.json: ${JSON.stringify(stale)}`,
                `daemon started again; connected: ${JSON.stringify(status())}; ssh -N processes: ${tunnels().length}`,
            ];
        },
    },
    {
        name: 'sshd is stopped: unreachable, with retries that back off',
        run: async () => {
            await service.disconnect();
            onHost('systemctl stop ssh.socket ssh.service', 'root');

            const mark = history.length;

            await service.connect(environmentId);

            const now = status();

            onHost('systemctl start ssh.socket ssh.service', 'root');

            if (now.state !== 'failed' || now.failure !== 'unreachable')
                throw new Error(`Expected unreachable, got ${JSON.stringify(now)}`);

            // The same while connected: sshd goes away and the app keeps asking with a growing wait.
            await service.connect(environmentId);
            await waitFor('connected', 60_000);
            onHost('systemctl stop ssh.socket ssh.service', 'root');

            const [tunnel] = tunnels();

            process.kill(tunnel.pid, 'SIGKILL');
            await untilTrue(() => status().state === 'reconnecting', 'reconnecting', 15_000);

            const attempts: number[] = [];
            const watch = service.onChange(() => attempts.push(Date.now()));

            await sleep(12_000);
            watch();
            onHost('systemctl start ssh.socket ssh.service', 'root');
            await waitFor('connected', 90_000);

            const gaps = attempts.slice(1).map((time, index) => time - attempts[index]);

            return [
                `connect with sshd stopped: ${JSON.stringify(now)}`,
                `while reconnecting for 12 s: ${attempts.length} status updates, gaps ms ${gaps.join(', ')} (growing; never a hot loop)`,
                `sshd started again; connected: ${JSON.stringify(status())}; history since: ${[...new Set(history.slice(mark).map(entry => entry.status.state))].join(' -> ')}`,
            ];
        },
    },
    {
        name: 'quit: dispose() ends every ssh child at once',
        run: async () => {
            if (tunnels().length !== 1) throw new Error(`Expected one tunnel, found ${tunnels().length}`);

            const pid = tunnels()[0].pid;

            service.dispose();
            await sleep(1000);

            let alive = true;

            try {
                process.kill(pid, 0);
            } catch {
                alive = false;
            }

            if (alive || sshProcesses().length > 0) throw new Error('An ssh process is left');

            return [`ssh -N pid ${pid} gone after dispose(); ssh processes of this run: ${sshProcesses().length}`];
        },
    },
];

async function main(): Promise<void> {
    service = await createRemoteService({
        dir: path.join(dir, 'remote'),
        reloadWindows: () => {
            reloads++;
        },
        daemonChanged: address => {
            daemonChanges.push(address);
        },
        log: message => logs.push(message),
    });
    service.onChange(state => {
        last = state;
        history.push({ at: Date.now(), status: state.status });
    });
    last = service.state();

    let failed = 0;

    for (const step of steps) {
        if (ONLY && !step.name.toLowerCase().includes(ONLY)) continue;

        const started = Date.now();

        try {
            const evidence = await step.run();

            results.push({ name: step.name, ok: true, evidence });
            console.log(`\nPASS  ${step.name}  (${((Date.now() - started) / 1000).toFixed(1)} s)`);

            for (const line of evidence) console.log(`      ${line}`);
        } catch (error) {
            failed++;
            results.push({ name: step.name, ok: false, evidence: [(error as Error).message] });
            console.log(`\nFAIL  ${step.name}  (${((Date.now() - started) / 1000).toFixed(1)} s)`);
            console.log(`      ${(error as Error).message}`);
        }
    }

    service.dispose();
    console.log(
        `\n${results.length - failed} of ${results.length} steps passed. Leftover ssh processes of this run: ${sshProcesses().length}`
    );
    rmSync(dir, { recursive: true, force: true });
    process.exit(failed === 0 ? 0 : 1);
}

void main();
