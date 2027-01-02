import { mkdtemp, rm } from 'node:fs/promises';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Server, Socket } from 'node:net';

const loopback = '127.0.0.1';
export const RELAY_PATH = '/run/clowdy-network';

/** The only network input the host relay accepts is bytes for its fixed local destination. */
export async function openAgentRelay(ports: number[]) {
    const directory = await mkdtemp(join(tmpdir(), 'clowdy-relay-'));
    const servers: Server[] = [];
    const sockets = new Set<Socket>();
    const close = async () => {
        for (const socket of sockets) socket.destroy();
        await Promise.all(servers.map(server => new Promise<void>(resolve => server.close(() => resolve()))));
        await rm(directory, { recursive: true, force: true });
    };

    try {
        for (const port of ports) {
            const server = createServer(source => {
                const destination = connect({ host: loopback, port });
                for (const socket of [source, destination]) {
                    sockets.add(socket);
                    socket.once('close', () => sockets.delete(socket));
                    socket.once('error', () => {
                        source.destroy();
                        destination.destroy();
                    });
                }
                source.pipe(destination).pipe(source);
            });
            servers.push(server);
            await new Promise<void>((resolve, reject) => {
                server.once('error', reject);
                server.listen(join(directory, `${port}.sock`), () => {
                    server.off('error', reject);
                    server.on('error', () => server.close());
                    resolve();
                });
            });
        }
    } catch (error) {
        await close();
        throw error;
    }
    return { directory, close };
}

/** Run by the trusted Bun executable inside the namespace. The child inherits the three ACP pipes. */
export const AGENT_ISOLATION_ENTRY = `
import { readFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';

const launch = JSON.parse(readFileSync('/run/clowdy-launch/agent.json', 'utf8'));

for (const port of launch.relayPorts) {
    const server = createServer(source => {
        const destination = connect('${RELAY_PATH}/' + port + '.sock');
        function close() {
            source.destroy();
            destination.destroy();
        }
        source.on('error', close);
        destination.on('error', close);
        source.pipe(destination).pipe(source);
    });
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '${loopback}', resolve);
    });
}

const child = Bun.spawn([launch.command, ...launch.args], {
    cwd: launch.cwd,
    env: launch.env,
    stdin: 'inherit',
    stdout: 'inherit',
    stderr: 'inherit',
});
process.exit(await child.exited);
`;
