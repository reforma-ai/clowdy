// Scripted ACP session: bun acp-script.mjs <out.json> <cwd> <steps.json> <program> [args...]
// steps: array of {method, params} where params may use "$SESSION" for the session id. Prints each response and notifications summary.
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';

const [out, cwd, stepsFile, program, ...args] = process.argv.slice(2);
const steps = JSON.parse(readFileSync(stepsFile, 'utf8'));
const record = { program, args, cwd, steps: [], notifications: [], stderr: '' };
const child = spawn(program, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'], env: process.env });
let buffer = '';
let nextId = 1;
const pending = new Map();
child.stderr.on('data', c => { record.stderr += c.toString(); });
child.stdout.on('data', chunk => {
    buffer += chunk.toString();
    let i;
    while ((i = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, i).trim(); buffer = buffer.slice(i + 1);
        if (!line) continue;
        let m; try { m = JSON.parse(line); } catch { record.notifications.push({ raw: line }); continue; }
        if (m.id !== undefined && pending.has(m.id) && (m.result !== undefined || m.error)) { pending.get(m.id)(m); pending.delete(m.id); }
        else if (m.id !== undefined && m.method) {
            record.notifications.push({ request: m });
            const reply = { jsonrpc: '2.0', id: m.id };
            if (m.method === 'session/request_permission') reply.result = { outcome: { outcome: 'cancelled' } };
            else reply.error = { code: -32601, message: 'not supported by the probe' };
            child.stdin.write(JSON.stringify(reply) + '\n');
        } else record.notifications.push(m);
    }
});
const call = (method, params, ms = 60000) => new Promise(resolve => {
    const id = nextId++;
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    const t = setTimeout(() => { pending.delete(id); resolve({ timeout: true }); }, ms);
    pending.set(id, r => { clearTimeout(t); resolve(r); });
});
let session;
for (const step of steps) {
    if (step.sleep) { await new Promise(r => setTimeout(r, step.sleep)); continue; }
    const params = JSON.parse(JSON.stringify(step.params ?? {}).replaceAll('$SESSION', session ?? 'none').replaceAll('$CWD', cwd));
    const before = record.notifications.length;
    const res = await call(step.method, params, step.timeout ?? 60000);
    if (step.method === 'session/new') session = res.result?.sessionId;
    record.steps.push({ method: step.method, params, res, notifications: record.notifications.slice(before) });
}
child.stdin.end();
setTimeout(() => child.kill('SIGKILL'), 1500);
writeFileSync(out, JSON.stringify(record, null, 2));
process.exit(0);
