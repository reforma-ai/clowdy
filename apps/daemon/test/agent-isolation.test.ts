import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { AgentIsolationRunner } from '../src/engine/agentIsolation';
import { spawnInOwnGroup } from '../src/engine/process';

import type { AgentIsolationPolicy } from '@clowdy/protocol';

const policy: AgentIsolationPolicy = { enabled: true, paths: [], network: 'local-models', modelPorts: [] };
const support = await new AgentIsolationRunner({ dataDir: tmpdir() }, () => policy).support();

test.skipIf(!support.available)(
    'a child sees only the files and loopback endpoints granted to its isolated session',
    async () => {
        const fixture = await mkdtemp(join(tmpdir(), 'clowdy-agent-fixture-'));
        const project = join(fixture, 'project');
        const reference = join(fixture, 'reference');
        const dataDir = join(fixture, 'daemon');
        const privateFile = join(dataDir, 'private.txt');
        const model = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('model fixture') });
        const bridge = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('bridge fixture') });
        const hidden = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('hidden fixture') });
        try {
            const modelPort = model.port;
            if (!modelPort || !bridge.port || !hidden.port)
                throw new Error('The test relay endpoints must listen on TCP');
            for (const path of [project, reference, dataDir]) await mkdir(path);
            await writeFile(privateFile, 'private fixture');
            await symlink(privateFile, join(project, 'link'));
            await writeFile(join(reference, 'notes'), 'reference fixture');
            const runner = new AgentIsolationRunner({ dataDir }, () => ({
                ...policy,
                paths: [{ path: reference, access: 'read' }],
                modelPorts: [modelPort],
            }));
            const code = `
            const [reference, privateFile, model, bridge, hidden] = process.argv.slice(1);
            const start = Bun.spawn(['/bin/sh', '-c', 'test ! -r "$1" && test ! -r link && ! touch "$2/probe" && touch wrote', '--', privateFile, reference], {stderr:'ignore'});
            const endpoint = async port => {
                try {
                    return await (await fetch('http://127.0.0.1:' + port, { signal: AbortSignal.timeout(1000) })).text();
                } catch {
                    return 'unreachable';
                }
            };
            console.log(JSON.stringify({
                childPassed: (await start.exited) === 0,
                reference: await Bun.file(reference + '/notes').text(),
                ambient: process.env.CLOWDY_PROBE_PRIVATE ?? null,
                model: await endpoint(model),
                bridge: await endpoint(bridge),
                hidden: await endpoint(hidden),
            }));
        `;
            const started = await runner.launch(
                {
                    command: process.execPath,
                    args: [
                        '-e',
                        code,
                        reference,
                        privateFile,
                        String(model.port),
                        String(bridge.port),
                        String(hidden.port),
                    ],
                    cwd: project,
                    env: { CLOWDY_PROBE_PRIVATE: 'inherited secret' },
                },
                {
                    agentId: 'probe',
                    program: process.execPath,
                    explicitEnvironment: {},
                    scope: () => ({ projectId: 'probe', actorKey: 'owner', paths: [project] }),
                    readPaths: [],
                    bridgePort: bridge.port,
                    signal: new AbortController().signal,
                },
                spawnInOwnGroup
            );
            if (!started) throw new Error('Expected an isolated process');
            let stdout = '';
            started.process.child.stdout?.on('data', chunk => {
                stdout += String(chunk);
            });
            await started.process.closed;
            if (started.process.child.exitCode !== 0 || !stdout) throw new Error(started.process.stderr());

            expect(JSON.parse(stdout)).toEqual({
                childPassed: true,
                reference: 'reference fixture',
                ambient: null,
                model: 'model fixture',
                bridge: 'bridge fixture',
                hidden: 'unreachable',
            });
        } finally {
            for (const server of [model, bridge, hidden]) server.stop(true);
            await rm(fixture, { recursive: true, force: true });
        }
    }
);

test.skipIf(!support.available)('two members of the same Space have separate isolated provider homes', async () => {
    const fixture = await mkdtemp(join(tmpdir(), 'clowdy-home-fixture-'));
    const project = join(fixture, 'project');
    const dataDir = join(fixture, 'daemon');
    try {
        await mkdir(project);
        const runner = new AgentIsolationRunner({ dataDir }, () => ({ ...policy, network: 'clowdy' }));
        const inHome = async (actorKey: string, script: string) => {
            const started = await runner.launch(
                { command: '/bin/sh', args: ['-ec', script], cwd: project, env: {} },
                {
                    agentId: 'probe',
                    program: '/bin/sh',
                    explicitEnvironment: {},
                    scope: () => ({ projectId: 'shared', actorKey, paths: [project] }),
                    readPaths: [],
                    signal: new AbortController().signal,
                },
                spawnInOwnGroup
            );
            if (!started) throw new Error('Expected an isolated process');
            await started.process.closed;
            if (started.process.child.exitCode !== 0) throw new Error(started.process.stderr());
        };
        await inHome('alice', 'touch "$HOME/private"');
        await inHome('bob', 'test ! -e "$HOME/private"');
        await inHome('alice', 'test -e "$HOME/private"');
    } finally {
        await rm(fixture, { recursive: true, force: true });
    }
});
