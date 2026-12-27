// CLO-1025 orchestrator: one measured run per invocation.
// bun measure.mjs --mode=stream|legacy --delay=<ms one way> --rep=<n> [--clicks=10] [--burst=5] [--seed=n]
// Starts the delay link (host), the disposable container (own name, own ports 5791/5792), waits for the connection
// file, runs the hidden Electron client against the host Vite on 5689, collects evidence, tears everything down.
import {existsSync, mkdirSync, readFileSync, rmSync, appendFileSync, writeFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {probe} from './probe.mjs';
import {probeDrag} from './probe-drag.mjs';

const args = Object.fromEntries(process.argv.slice(2).map(a => a.replace(/^--/, '').split('=')));
const mode = args.mode ?? 'stream';
const delay = Number(args.delay ?? 0);
const rep = Number(args.rep ?? 1);
const clicks = Number(args.clicks ?? 10);
const burst = Number(args.burst ?? 5);
const seed = Number(args.seed ?? 1025 + rep);
const tag = args.tag ?? '';
const dragging = args.drag === '1';
const input = args.input ?? 'click';
const settleMs = Number(args.settle ?? 4000);
const resultsFile = args.results ?? 'results-clo1025.jsonl';
const folder = import.meta.dir;
const repo = resolve(folder, '../../../..');
const runs = join(folder, 'runs');
mkdirSync(runs, {recursive: true});
const id = `${tag}${mode}-d${delay}-r${rep}`;
const name = `clo1030-${id}`;
const linkLog = join(runs, `${id}.link.json`);
const containerLog = join(runs, `${id}.container.log`);
const png = join(runs, `${id}.png`);
const SECCOMP = process.env.CLO1025_SECCOMP ?? '/tmp/clo1013-scratch/seccomp/playwright-seccomp.json';
const connection = join(folder, 'connection.json');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const load = async () => (await Bun.file('/proc/loadavg').exists()) ? '' : (await Bun.$`uptime`.text()).trim().split('load averages:')[1]?.trim() ?? '';

const viteUp = await fetch('http://127.0.0.1:5689/').then(r => r.ok, () => false);
if (!viteUp) throw new Error('host Vite on 5689 is not running (start vite.mjs first)');
rmSync(connection, {force: true});
const hostLoadBefore = (await Bun.$`uptime`.text()).trim();
const containersBefore = (await Bun.$`docker ps -q`.text()).trim().split('\n').filter(Boolean).length;

const link = Bun.spawn(['bun', join(folder, 'link.mjs'), '5691', '5791', String(delay), linkLog], {stdout: 'ignore', stderr: 'inherit'});
await sleep(400);

const container = Bun.spawn([
    'docker', 'run', '--name', name, '--rm', '--init', '--pull', 'never',
    '--cap-drop', 'ALL', '--cap-add', 'SYS_CHROOT', '--security-opt', 'no-new-privileges',
    '--security-opt', `seccomp=${SECCOMP}`, '--shm-size', '256m',
    '-e', 'CLOWDY_HOSTED_BROWSER=/usr/bin/chromium-headless-shell', '-w', '/repo',
    '--mount', `type=bind,src=${repo},dst=/repo,readonly`,
    '--mount', `type=bind,src=${folder},dst=/evidence`,
    '-p', '127.0.0.1:5791:5391', '-p', '127.0.0.1:5792:5392',
    '--entrypoint', '/usr/local/bin/bun', 'clo1015-chromium-bun:latest',
    'test', '/repo/.briefback/clo-281-browser-automation/remote-next/performance-relay/relay.test.ts',
], {stdout: Bun.file(containerLog), stderr: Bun.file(containerLog)});

const started = Date.now();
while (!existsSync(connection)) {
    if (container.exitCode !== null) throw new Error(`container exited ${container.exitCode} before the connection file; see ${containerLog}`);
    if (Date.now() - started > 120000) throw new Error('timed out waiting for the connection file');
    await sleep(300);
}
await sleep(500);

const info = JSON.parse(readFileSync(connection, 'utf8'));
const page = `http://127.0.0.1:5689/?fixtures=static${mode === 'legacy' ? '&legacy=1' : ''}${args.serial === '1' ? '&serial=1' : ''}`;
const script = `(${(dragging ? probeDrag : probe).toString()})(${JSON.stringify({clicks, burstClicks: burst, seed, legacy: mode === 'legacy', input, settleMs})})`;
const client = Bun.spawn([
    'bun', 'apps/desktop/scripts/screenshot.ts', '--url', page, '--out', png, '--width', '650', '--height', '680',
    '--eval', `import('/@fs${folder}/fixture.tsx').then(()=>true)`,
    '--eval', 'new Promise(r=>setTimeout(r,300))',
    '--eval', script,
    '--delay', '200',
], {cwd: repo, stdout: 'pipe', stderr: 'pipe'});
const [clientOut, clientErr] = await Promise.all([new Response(client.stdout).text(), new Response(client.stderr).text()]);
const clientExit = await client.exited;
const line = clientOut.split('\n').find(l => l.includes('CLO1025 '));
const result = line ? JSON.parse(line.slice(line.indexOf('CLO1025 ') + 8).replace(/^"|"$/g, '').replace(/\\"/g, '"')) : null;

const evidence = await fetch('http://127.0.0.1:5792/').then(r => r.json()).catch(() => []);
writeFileSync(join(runs, `${id}.evidence.json`), JSON.stringify(evidence));
container.kill('SIGTERM');
await Promise.race([container.exited, sleep(20000)]);
if (container.exitCode === null) await Bun.$`docker kill ${name}`.nothrow().quiet();
link.kill('SIGTERM');
await sleep(400);
rmSync(connection, {force: true});
const linkData = existsSync(linkLog) ? JSON.parse(readFileSync(linkLog, 'utf8')) : {log: []};
const hostLoadAfter = (await Bun.$`uptime`.text()).trim();
const containersAfter = (await Bun.$`docker ps -q`.text()).trim().split('\n').filter(Boolean).length;

const bytes = (from, to, dir) => linkData.log.filter(([t, d]) => d === dir && t >= from && t <= to).reduce((s, [, , n]) => s + n, 0);
const sorted = [...(result?.clicks ?? []).map(c => c.latencyMs).filter(x => x != null)].sort((a, b) => a - b);
const pct = p => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] : null);
const round = x => (x == null ? null : Math.round(x * 10) / 10);
const ph = result?.phase;
const windowEnd = ph ? ph.wallEnd + 2 * delay + 200 : 0;
const downBytes = ph ? bytes(ph.wallStart, windowEnd, 'down') : null;
const upBytes = ph ? bytes(ph.wallStart, windowEnd, 'up') : null;
const eventsN = evidence.map(e => e.n);
const eventsOk = eventsN.length === clicks + burst && eventsN.every((n, i) => n === i + 1) && evidence.every(e => e.trusted === true);
const row = {
    id, mode, input, settleMs, delayMs: delay, rep, seed, clicks, burst, clientExit,
    checkedRevision: readFileSync(join(repo, 'REVISION'), 'utf8').trim(),
    clickLatencyMs: result?.clicks.map(c => round(c.latencyMs)) ?? null,
    p50Ms: round(pct(50)), p90Ms: round(pct(90)), timeouts: result ? result.clicks.filter(c => c.latencyMs == null).length : null,
    burstFinalLatencyMs: round(result?.burst?.finalLatencyMs ?? null),
    phaseMs: ph ? Math.round(ph.durationMs) : null,
    deliveredFrames: result?.delivered ?? null,
    presentedFrames: result?.presented ?? null,
    rafTicks: result?.rafTicks ?? null,
    acks: result?.acks ?? null,
    controls: result?.controls ?? null,
    httpRequests: result?.httpRequests ?? null,
    cropSizes: result?.cropSizes ?? null,
    imageNatural: result?.imageNatural ?? null,
    timeline: result?.timeline ?? null,
    dispatchTimes: result?.dispatchTimes ?? null,
    linkDownBytes: downBytes,
    linkUpBytes: upBytes,
    downBytesPerDeliveredFrame: downBytes != null && result?.delivered ? Math.round(downBytes / result.delivered) : null,
    eventsOrdered: eventsOk,
    eventsCount: evidence.length,
    hostLoadBefore, hostLoadAfter, containersBefore, containersAfter,
    clientStderrTail: clientErr.split('\n').slice(-3).join(' | ').slice(0, 300),
    evidence: join('runs', `${id}.evidence.json`),
    probe: join('runs', `${id}.probe.json`),
    png: join('runs', `${id}.png`),
    linkLog: join('runs', `${id}.link.json`),
    containerLog: join('runs', `${id}.container.log`),
};
appendFileSync(join(folder, resultsFile), JSON.stringify(row) + '\n');
if (result) writeFileSync(join(runs, `${id}.probe.json`), JSON.stringify(result));
console.log(JSON.stringify(row, null, 1));
