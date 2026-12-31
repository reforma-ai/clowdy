import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'vite';

const temp = await mkdtemp(join(tmpdir(), 'clowdy-transcript-'));
const server = await createServer({
    cacheDir: join(temp, 'cache'),
    server: { host: '127.0.0.1', port: 0 },
    plugins: [
        {
            name: 'transcript-fixture',
            configureServer(instance) {
                instance.middlewares.use('/transcript-fixture', async (_req, res) => {
                    res.setHeader('content-type', 'text/html');
                    res.end(
                        await instance.transformIndexHtml(
                            '/transcript-fixture',
                            `<html><head></head><body><div id="root" style="height:700px;display:flex"></div><script type="module" src="/@fs/${import.meta.dir}/transport-transcript-page.tsx"></script></body></html>`
                        )
                    );
                });
            },
        },
    ],
});
try {
    await server.listen();
    const address = server.httpServer!.address() as { port: number };
    const command = [
        'bun',
        'scripts/screenshot.ts',
        '--url',
        `http://127.0.0.1:${address.port}/transcript-fixture`,
        '--out',
        process.argv[3]!,
        '--wait-for',
        '#root',
        '--eval',
        '(async()=>{for(let i=0;i<150&&!window.acceptance;i++)await new Promise(r=>setTimeout(r,100));if(!window.acceptance)throw new Error("Fixture did not initialize");return window.acceptance()})()',
        '--logs',
        ...process.argv.slice(4),
    ];
    const child = Bun.spawn(command, { stdout: 'pipe', stderr: 'pipe' });
    const [out, err, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
    ]);
    await writeFile(process.argv[2]!, JSON.stringify({ command, code, output: out + err }, null, 2));
    console.log(out + err);
    if (code) throw new Error('Transcript acceptance failed');
} finally {
    await server.close();
    await rm(temp, { recursive: true, force: true });
}
