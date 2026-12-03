// usage: bun run.ts <cwd> <timeoutMs> <stdinFile|-> <outPrefix> -- <program> [args...]
// env: inherited from this process (set it with `env VAR=... bun run.ts ...`)
const [cwd, timeoutMs, stdinFile, outPrefix, , program, ...args] = process.argv.slice(2);
const input = stdinFile === '-' ? undefined : await Bun.file(stdinFile).bytes();
const started = performance.now();
const proc = Bun.spawn([program, ...args], {
    cwd,
    stdin: input ?? 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
    env: process.env as Record<string, string>,
});
let timedOut = false;
const timer = setTimeout(() => {
    timedOut = true;
    proc.kill('SIGKILL');
}, Number(timeoutMs));
const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
const code = await proc.exited;
clearTimeout(timer);
const secs = ((performance.now() - started) / 1000).toFixed(2);
await Bun.write(`${outPrefix}.out`, stdout);
await Bun.write(`${outPrefix}.err`, stderr);
console.log(JSON.stringify({ code, timedOut, secs: Number(secs), stdoutBytes: stdout.length, stderrBytes: stderr.length }));
