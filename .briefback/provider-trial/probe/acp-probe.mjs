// Raw ACP probe: initialize + session/new (no prompt). Usage: bun acp-probe.mjs <out.json> <cwd> <program> [args...]
// Env: PROBE_ELICIT=1 advertises elicitation.form; PROBE_AUTH=<methodId> calls authenticate before session/new; PROBE_WAIT=<ms> keeps listening.
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';

const [out, cwd, program, ...args] = process.argv.slice(2);
const wait = Number(process.env.PROBE_WAIT ?? 3000);
const record = { program, args, cwd, startedAt: new Date().toISOString(), messages: [], stderr: '' };
const child = spawn(program, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'], env: process.env });
let buffer = '';
let nextId = 1;
const pending = new Map();

child.stderr.on('data', chunk => {
    record.stderr += chunk.toString();
});
child.stdout.on('data', chunk => {
    buffer += chunk.toString();
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (!line) continue;
        let message;
        try {
            message = JSON.parse(line);
        } catch {
            record.messages.push({ raw: line });
            continue;
        }
        record.messages.push({ in: message });
        if (message.id !== undefined && pending.has(message.id) && (message.result !== undefined || message.error)) {
            pending.get(message.id)(message);
            pending.delete(message.id);
        } else if (message.id !== undefined && message.method) {
            // a request from the agent: answer politely so it does not hang
            const reply = { jsonrpc: '2.0', id: message.id };
            if (message.method === 'session/request_permission') reply.result = { outcome: { outcome: 'cancelled' } };
            else reply.error = { code: -32601, message: 'not supported by the probe' };
            child.stdin.write(`${JSON.stringify(reply)}\n`);
            record.messages.push({ out: reply });
        }
    }
});

function call(method, params, timeoutMs = 60000) {
    const id = nextId++;
    const message = { jsonrpc: '2.0', id, method, params };
    record.messages.push({ out: message });
    child.stdin.write(`${JSON.stringify(message)}\n`);
    return new Promise(resolve => {
        const timer = setTimeout(() => {
            pending.delete(id);
            resolve({ timeout: true });
        }, timeoutMs);
        pending.set(id, response => {
            clearTimeout(timer);
            resolve(response);
        });
    });
}

const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));

try {
    const clientCapabilities = {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
        ...(process.env.PROBE_ELICIT ? { elicitation: { form: {} } } : {}),
    };
    const init = await call('initialize', {
        protocolVersion: 1,
        clientCapabilities,
        clientInfo: { name: 'clowdy', title: 'Clowdy', version: '0' },
    });
    record.initialize = init;
    if (process.env.PROBE_AUTH) record.authenticate = await call('authenticate', { methodId: process.env.PROBE_AUTH });
    const session = await call('session/new', { cwd, mcpServers: [] });
    record.sessionNew = session;
    await new Promise(resolve => setTimeout(resolve, wait));
    if (process.env.PROBE_CLOSE && session.result?.sessionId) {
        record.close = await call('session/close', { sessionId: session.result.sessionId }, 5000);
    }
} catch (error) {
    record.error = String(error);
} finally {
    child.stdin.end();
    setTimeout(() => child.kill('SIGTERM'), 1500);
    record.exit = await Promise.race([exited, new Promise(resolve => setTimeout(() => resolve('still running, killed'), 4000))]);
    child.kill('SIGKILL');
    writeFileSync(out, JSON.stringify(record, null, 2));
    console.log(JSON.stringify({ initialize: record.initialize?.result ?? record.initialize, sessionNew: record.sessionNew, stderr: record.stderr.slice(-800) }, null, 2));
    process.exit(0);
}
