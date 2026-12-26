/**
 * How long a cheap read waits while slow git and GitHub reads hold every slot they may have (CLO-956). The real client transport talks to
 * the real interactive session over a real local WebSocket; only the route bodies are made up: a slow route answers after `--slow-ms`, any other at once.
 *
 *   bun .briefback/runtime-speedup/tools/request-queue.ts [--root <checkout>] [--slow-ms 5000] [--slow 12] [--old-daemon]
 *
 * `--root` measures another checkout with the same harness (a detached worktree of the commit before, with `bun install` run in it).
 * `--old-daemon` runs every background route from one pool, as a daemon from before this change does.
 */
import { resolve } from 'node:path';

const option = (name: string) => {
    const index = process.argv.indexOf(`--${name}`);
    return index < 0 ? undefined : process.argv[index + 1];
};
const root = resolve(option('root') ?? `${import.meta.dir}/../../..`);
const slowMs = Number(option('slow-ms') ?? 5000);
const slowCount = Number(option('slow') ?? 12);
const oldDaemon = process.argv.includes('--old-daemon');

const { InteractiveSession } = await import(`${root}/apps/daemon/src/http/interactive-session.ts`);
const { daemonInteractiveHost } = await import(`${root}/apps/daemon/src/http/interactive-socket.ts`);
const { HttpTransport } = await import(`${root}/packages/app/src/daemon/httpTransport.ts`);

const SLOW = /\/(?:worktrees|pull-requests?|github-access|git)$/;
const started = new Map<string, number>();
let slowRunning = 0;
let slowPeak = 0;
const big = { rows: Array.from({ length: 12_000 }, (_, id) => ({ id, title: `Row ${id}`, text: 'x'.repeat(220) })) };

const { slow, ...plain } = daemonInteractiveHost({} as never, async (request: Request) => {
    const { pathname } = new URL(request.url);
    if (!started.has(pathname)) started.set(pathname, performance.now());
    if (SLOW.test(pathname)) {
        slowPeak = Math.max(slowPeak, ++slowRunning);
        await Bun.sleep(slowMs);
        slowRunning--;
        return Response.json([]);
    }
    if (pathname === '/v1/commands') return Response.json({ ok: true, requestId: 'benchmark' });
    return Response.json(pathname.endsWith('/snapshot') ? big : {});
});
const host = { ...plain, ...(!oldDaemon && slow && { slow }), feed: undefined };

const server = Bun.serve<{ session?: any }>({
    hostname: '127.0.0.1',
    port: 0,
    fetch: (request, self) =>
        self.upgrade(request, { data: {}, headers: { 'sec-websocket-protocol': 'clowdy.interactive.v1' } })
            ? undefined
            : new Response(null, { status: 400 }),
    websocket: {
        open(ws) {
            ws.data.session = new InteractiveSession(
                {
                    send: (text: string) => ws.send(text),
                    bufferedAmount: () => ws.getBufferedAmount(),
                    close: (code: number, reason: string) => ws.close(code, reason),
                },
                host
            );
            ws.data.session.open();
        },
        message: (ws, message) => ws.data.session.message(message),
        drain: ws => ws.data.session.drain(),
        close: ws => ws.data.session.closedBySocket(),
    },
});

// The session's own log of slow requests would bury the result.
console.warn = () => undefined;
const transport = new HttpTransport({ url: `http://127.0.0.1:${server.port}`, token: 'benchmark' });
const quiet = (read: Promise<unknown>) => read.catch(() => undefined);
await transport.getSkills();
await transport.getPowerSettings();

const waiting = Array.from({ length: slowCount }, (_, index) => quiet(transport.getProjectWorktrees(`prj_${index}`)));
await Bun.sleep(100);

const place = { folderId: 'folder' };
const cheap: Record<string, [string, () => Promise<unknown>]> = {
    servers: ['/v1/servers', () => transport.listServers('prj_a', place)],
    skills: ['/v1/skills', () => transport.getSkills()],
    agents: ['/v1/agents', () => transport.getAgents()],
    models: ['/v1/agents/claude/models', () => transport.getAgentModels('claude')],
    'projects/info': ['/v1/projects/info', () => transport.getProjectsInfo()],
    'git/head': ['/v1/projects/prj_a/git/head', () => transport.getGitHead('prj_a', place)],
    'command (foreground)': ['/v1/commands', () => transport.command({ type: 'probe' } as never)],
};
const asked = performance.now();
started.clear();
const rows = await Promise.all(
    Object.entries(cheap).map(async ([name, [path, read]]) => {
        await quiet(read());
        return { read: name, 'starts after ms': Math.round(((started.get(path) ?? Number.NaN) - asked) * 10) / 10 };
    })
);
console.log(`${root}\n${slowCount} slow reads of ${slowMs} ms, ${oldDaemon ? 'daemon with one pool' : 'this checkout’s daemon'}`);
console.table(rows);
await Promise.all(waiting);
console.log('slow reads running at once, at most:', slowPeak);

const times: number[] = [];
for (let round = 0; round < 25; round++) {
    const from = performance.now();
    await transport.getProjectSnapshot('prj_big');
    times.push(performance.now() - from);
}
console.log(
    `answer of ${(JSON.stringify(big).length / 1e6).toFixed(1)} MB, one reader, median of 25:`,
    times.sort((a, b) => a - b)[12]!.toFixed(1),
    'ms'
);
transport.close();
await server.stop(true);
process.exit(0);
