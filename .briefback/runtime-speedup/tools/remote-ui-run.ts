/** Serve private production bundles and launch separate hidden Electron processes, interleaved before/after. */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import electron from 'electron';

const before = process.argv[2] ?? '/tmp/clo959-ui-before';
const after = process.argv[3] ?? '/tmp/clo959-ui-after';
const output = process.argv[4] ?? '/tmp/clo959-ui-comparison.json';
const samples = Number(process.env.UI_SAMPLES ?? 3);
const scratch = await mkdtemp(join(tmpdir(), 'clo959-ui-run-'));
const fixture = resolve(import.meta.dir, 'remote-ui-electron.cjs');
const results: unknown[] = [];
const sourceSnapshots = {
    before: await Bun.file(join(before, 'source-hashes.json')).json(),
    after: await Bun.file(join(after, 'source-hashes.json')).json(),
};
const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
        const url = new URL(request.url);
        if (url.pathname.includes('..')) return new Response('Refused', { status: 400 });
        const path = url.pathname.replace(/^\/(before|after)\//, '');
        const folder = url.pathname.startsWith('/before/') ? before : after;
        const file = Bun.file(join(folder, path));
        if (await file.exists()) return new Response(file);
        const shared = Bun.file(join(before, path));
        if (await shared.exists()) return new Response(shared);
        return new Response('Not found', { status: 404 });
    },
});
try {
    for (let sample = 0; sample < samples; sample++) {
        for (const rtt of [0, 80, 250]) {
            for (const device of ['healthy', 'slow', 'dead', 'stalled']) {
                for (const version of ['before', 'after']) {
                    const profile = await mkdtemp(join(scratch, 'profile-'));
                    const png = sample === 0 && rtt === 0 ? join(scratch, `${version}-${device}.png`) : undefined;
                    const started = performance.now();
                    const child = Bun.spawn([electron as unknown as string, fixture], {
                        stdout: 'pipe',
                        stderr: 'pipe',
                        env: {
                            ...process.env,
                            ELECTRON_RUN_AS_NODE: undefined,
                            REMOTE_UI_PROFILE: profile,
                            REMOTE_UI_URL: `http://127.0.0.1:${server.port}/${version}/remote-ui.html?rtt=${rtt}&device=${device}`,
                            REMOTE_UI_PNG: png,
                        },
                    });
                    let result: Record<string, unknown> | undefined;
                    const stdout = (async () => {
                        let text = '';
                        for await (const chunk of child.stdout) {
                            text += new TextDecoder().decode(chunk);
                            for (const line of text.split('\n').slice(0, -1)) {
                                if (line.startsWith('REMOTE_UI_RESULT '))
                                    result = {
                                        ...JSON.parse(line.slice('REMOTE_UI_RESULT '.length)),
                                        processSpawnToUsableMs: performance.now() - started,
                                    };
                            }
                            text = text.slice(text.lastIndexOf('\n') + 1);
                        }
                        return text;
                    })();
                    const stderr = new Response(child.stderr).text();
                    const code = await child.exited;
                    await stdout;
                    const error = await stderr;
                    await rm(profile, { recursive: true, force: true });
                    if (code !== 0 || !result)
                        throw new Error(
                            `UI sample ${version}/${rtt}/${device} exited ${code}: ${error}; ${JSON.stringify(result)}`
                        );
                    results.push({ version, sample, rtt, device, png, ...result });
                    await writeFile(output, JSON.stringify({ scratch, samples, sourceSnapshots, results }, null, 2));
                    console.log(
                        JSON.stringify({
                            version,
                            sample,
                            rtt,
                            device,
                            spawnMs: result.processSpawnToUsableMs,
                            navigationMs: result.navigationStartToUsableMs,
                            rows: result.localChatRows,
                            png,
                        })
                    );
                }
            }
        }
    }
} finally {
    server.stop(true);
}
