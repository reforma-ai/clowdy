// Raw ACP chat driver for real prompts: bun acp-chat.mjs <out.json> <cwd> <steps.json> <program> [args...]
// Step kinds:
//   {method, params}                  one request; "$SESSION" and "$CWD" are replaced in params
//   {prompt, allow?: "once"|"reject"|"cancel", cancelAfter?: ms, timeout?: ms}   session/prompt; permission requests are answered by `allow` (default once)
//   {sleep: ms}
// Prints every notification as one trimmed line, and the permission requests in full.
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';

const [out, cwd, stepsFile, program, ...args] = process.argv.slice(2);
const steps = JSON.parse(readFileSync(stepsFile, 'utf8'));
const record = { program, args, cwd, steps: [], stderr: '' };
const child = spawn(program, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'], env: process.env });
let buffer = '';
let nextId = 1;
const pending = new Map();
let allow = 'once';
let current = [];
const show = (tag, value, n = 600) => {
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    console.log(`${tag} ${text.length > n ? `${text.slice(0, n)}…` : text}`);
};

child.stderr.on('data', c => {
    record.stderr += c.toString();
});
child.stdout.on('data', chunk => {
    buffer += chunk.toString();
    let i;
    while ((i = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, i).trim();
        buffer = buffer.slice(i + 1);
        if (!line) continue;
        let m;
        try {
            m = JSON.parse(line);
        } catch {
            current.push({ raw: line });
            show('RAW', line);
            continue;
        }
        if (m.id !== undefined && pending.has(m.id) && (m.result !== undefined || m.error)) {
            pending.get(m.id)(m);
            pending.delete(m.id);
        } else if (m.id !== undefined && m.method) {
            current.push({ request: m });
            show('REQUEST', m, 3000);
            const reply = { jsonrpc: '2.0', id: m.id };
            if (m.method === 'session/request_permission') {
                const options = m.params?.options ?? [];
                const pick =
                    allow === 'reject'
                        ? options.find(o => /reject/.test(o.kind))
                        : allow === 'once'
                          ? options.find(o => o.kind === 'allow_once')
                          : undefined;
                reply.result = pick ? { outcome: { outcome: 'selected', optionId: pick.optionId } } : { outcome: { outcome: 'cancelled' } };
                show('  ANSWER', reply.result);
            } else reply.error = { code: -32601, message: 'not supported by the probe' };
            child.stdin.write(`${JSON.stringify(reply)}\n`);
        } else {
            current.push(m);
            const u = m.params?.update;
            if (u) {
                const { sessionUpdate, ...rest } = u;
                if (sessionUpdate === 'available_commands_update') show('UPDATE', `available_commands ${rest.availableCommands.map(c => c.name).join(',')}`, 1500);
                else if (sessionUpdate === 'agent_message_chunk' || sessionUpdate === 'agent_thought_chunk') show('UPDATE', `${sessionUpdate} ${JSON.stringify(rest.content?.text ?? rest.content)}`);
                else show('UPDATE', `${sessionUpdate} ${JSON.stringify(rest)}`, 700);
            } else show('NOTE', m, 700);
        }
    }
});

const send = (method, params) => {
    const id = nextId++;
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    return id;
};
const call = (method, params, ms = 60000) =>
    new Promise(resolve => {
        const id = send(method, params);
        const t = setTimeout(() => {
            pending.delete(id);
            resolve({ timeout: true });
        }, ms);
        pending.set(id, r => {
            clearTimeout(t);
            resolve(r);
        });
    });

let session;
const sub = value => JSON.parse(JSON.stringify(value).replaceAll('$SESSION', session ?? 'none').replaceAll('$CWD', cwd));
for (const step of steps) {
    if (step.sleep) {
        await new Promise(r => setTimeout(r, step.sleep));
        continue;
    }
    current = [];
    if (step.prompt !== undefined) {
        allow = step.allow ?? 'once';
        console.log(`\n=== PROMPT ${JSON.stringify(step.prompt)} (allow ${allow})`);
        const params = { sessionId: session, prompt: [{ type: 'text', text: step.prompt }] };
        if (step.cancelAfter) {
            setTimeout(() => {
                console.log('=== CANCEL');
                child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: session } })}\n`);
            }, step.cancelAfter);
        }
        const res = await call('session/prompt', params, step.timeout ?? 120000);
        show('RESPONSE', res, 1500);
        record.steps.push({ prompt: step.prompt, res, notes: current });
        continue;
    }
    const params = sub(step.params ?? {});
    console.log(`\n=== ${step.method} ${JSON.stringify(params).slice(0, 300)}`);
    const res = await call(step.method, params, step.timeout ?? 60000);
    if (step.method === 'session/new') session = res.result?.sessionId;
    if (step.method === 'session/resume') session = params.sessionId;
    show('RESPONSE', res, step.full ? 6000 : 1500);
    record.steps.push({ method: step.method, params, res, notes: current });
}
child.stdin.end();
setTimeout(() => child.kill('SIGKILL'), 2000);
writeFileSync(out, JSON.stringify(record, null, 2));
process.exit(0);
