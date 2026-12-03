/**
 * A fake of the programs of Kimi Code and Qwen Code, for tests of their providers: `bun test/fake-agent-cli.ts <kimi|qwen> <arguments of the real program>`, started by a
 * shell wrapper that sets `FAKE_CLI_STATE` to a folder of the test's own. The answers are the ones the real programs gave on 2026-12-02 (Kimi Code 2.8.1, Qwen Code
 * 0.29.2, installed in an empty folder and probed with no account: `.briefback/chinese-agents/research/`), cut down to what Clowdy reads. What the real programs print when
 * signed in, or when a newer version exists, was never seen (no account, and nothing newer was published), so those lines are shaped after the vendor's source, not recorded.
 *
 * Files in the state folder: `version` (what `--version` prints), `next-version` (what an update that installs changes it to), `standalone` (a Qwen Code that installs its own updates), `start-mode` (the mode a session opens on: the person's own
 * configuration can change it), `signed-in` (its presence lets `session/new` succeed), `login-outcome` (`ok`, `fail`, or `hang` for a sign-in that waits), `log` (one line per start and per `session/set_config_option`).
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [kind, ...args] = process.argv.slice(2);
const state = process.env.FAKE_CLI_STATE ?? '';
const read = (name: string) =>
    existsSync(join(state, name)) ? readFileSync(join(state, name), 'utf8').trim() : undefined;
const log = (line: string) => appendFileSync(join(state, 'log'), `${line}\n`);

log(`${kind} ${args.join(' ')}`.trim());

const version = read('version') ?? '0.0.0';

const MODES = {
    kimi: [
        { value: 'default', name: 'Default', description: 'Manual approvals; tools execute normally.' },
        { value: 'plan', name: 'Plan', description: 'Read-only planning; no tool execution.' },
        { value: 'auto', name: 'Auto', description: 'Auto-approve safe operations.' },
        { value: 'yolo', name: 'YOLO', description: 'Auto-approve everything.' },
    ],
    qwen: [
        { value: 'plan', name: 'Plan', description: 'Analyze only, do not modify files or execute commands' },
        { value: 'default', name: 'Default', description: 'Require approval for file edits or shell commands' },
        { value: 'auto-edit', name: 'Auto Edit', description: 'Automatically approve file edits' },
        { value: 'auto', name: 'Auto', description: 'LLM classifier auto-approves safe actions, blocks risky ones' },
        { value: 'yolo', name: 'YOLO', description: 'Automatically approve all tools' },
    ],
};

/** `initialize`, as the real program answered it with nothing signed in. */
function initialize() {
    if (kind === 'kimi') {
        return {
            protocolVersion: 1,
            agentCapabilities: {
                loadSession: true,
                promptCapabilities: { image: true, audio: false, embeddedContext: true },
                sessionCapabilities: {
                    list: {},
                    resume: {},
                    close: {},
                    delete: {},
                    fork: {},
                    additionalDirectories: {},
                },
                mcpCapabilities: { http: true, sse: true },
                auth: { logout: {} },
            },
            authMethods: [
                {
                    id: 'login',
                    type: 'terminal',
                    name: 'Login with Kimi account',
                    description: 'Open the device-code login flow in a terminal.',
                    args: ['--login'],
                    env: {},
                },
            ],
            agentInfo: { name: 'Kimi Code CLI', version },
        };
    }

    return {
        protocolVersion: 1,
        agentInfo: { name: 'qwen-code', title: 'Qwen Code', version },
        authMethods: [
            {
                id: 'openai',
                name: 'Use OpenAI API key',
                description: 'Requires setting the `OPENAI_API_KEY` environment variable',
                _meta: { type: 'terminal', args: ['--auth-type=openai'] },
            },
        ],
        agentCapabilities: {
            loadSession: true,
            promptCapabilities: { image: true, audio: true, embeddedContext: true },
            sessionCapabilities: { list: {}, resume: {} },
            mcpCapabilities: { sse: true, http: true },
        },
    };
}

let mode = read('start-mode') ?? (kind === 'kimi' ? 'default' : 'auto');

/** The options `session/new` listed once a model was configured (a fake local one: no account was used), in the order the real program gave them. */
function options() {
    const model = { value: 'fake/model', name: 'fake-model' };

    return [
        { type: 'select', id: 'model', name: 'Model', category: 'model', currentValue: model.value, options: [model] },
        {
            type: 'select',
            id: 'mode',
            name: 'Mode',
            category: 'mode',
            currentValue: mode,
            options: MODES[kind as 'kimi' | 'qwen'],
        },
    ];
}

function reply(message: unknown) {
    process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...(message as object) })}\n`);
}

function serve() {
    let buffered = '';

    process.stdin.setEncoding('utf8').on('data', chunk => {
        buffered += chunk;

        for (let end = buffered.indexOf('\n'); end >= 0; end = buffered.indexOf('\n')) {
            const line = buffered.slice(0, end);

            buffered = buffered.slice(end + 1);

            if (line.trim()) handle(JSON.parse(line));
        }
    });
    process.stdin.on('end', () => process.exit(0));
}

function handle(message: { id?: number; method?: string; params?: Record<string, unknown> }) {
    const { id, method, params = {} } = message;

    if (id === undefined) return;

    switch (method) {
        case 'initialize':
            return reply({ id, result: initialize() });
        case 'session/new':
            if (!existsSync(join(state, 'signed-in'))) {
                return reply({
                    id,
                    error: {
                        code: -32000,
                        message:
                            kind === 'kimi'
                                ? 'Authentication required'
                                : 'Authentication required: Use /auth to sign in or configure a model first.',
                    },
                });
            }

            return reply({
                id,
                result: {
                    sessionId: 'fake-session-1',
                    configOptions: options(),
                    modes: {
                        currentModeId: mode,
                        availableModes: MODES[kind as 'kimi' | 'qwen'].map(({ value, ...rest }) => ({
                            id: value,
                            ...rest,
                        })),
                    },
                },
            });
        case 'session/set_config_option':
            log(`set ${String(params.configId)}=${String(params.value)}`);
            if (params.configId === 'mode') mode = String(params.value);

            return reply({ id, result: { configOptions: options() } });
        case 'session/set_mode':
            log(`set mode=${String(params.modeId)}`);
            mode = String(params.modeId);

            return reply({ id, result: {} });
        case 'session/prompt':
            reply({
                method: 'session/update',
                params: {
                    sessionId: params.sessionId,
                    update: {
                        sessionUpdate: 'agent_message_chunk',
                        content: { type: 'text', text: `${kind} answers in ${mode}` },
                    },
                },
            });

            return reply({ id, result: { stopReason: 'end_turn' } });
        default:
            return reply({ id, error: { code: -32601, message: `Method not found: ${method}` } });
    }
}

/** What the vendor's own sign-in prints to standard error, shaped after `runLoginFlow` of Kimi Code 2.8.1 (the link and the code are made up). */
async function kimiLogin() {
    process.stderr.write(
        [
            '',
            'Opening browser for Kimi device login: https://www.kimi.com/code/authorize_device?user_code=ABCD-EFGH',
            'If the browser did not open, paste the URL above and enter code: ABCD-EFGH',
            'Code expires in 600s.',
            'Waiting for authorization to complete…',
            '',
        ].join('\n')
    );

    const outcome = read('login-outcome') ?? 'ok';

    if (outcome === 'hang') await new Promise(() => setTimeout(() => undefined, 60_000));

    if (outcome === 'fail') {
        process.stderr.write('Login failed: the code expired\n');
        process.exit(1);
    }

    writeFileSync(join(state, 'signed-in'), '');
    process.stderr.write('Logged in to Kimi Code.\n');
    process.exit(0);
}

/** `kimi update`: without `--yes` a program with no terminal only prints the command; with it the program installs, or says it is current. */
function kimiUpdate() {
    const next = read('next-version');

    if (!next || next === version) {
        process.stdout.write(`Kimi Code is already up to date (v${version}).\n`);
        process.exit(0);
    }

    if (!args.includes('--yes') && !args.includes('-y')) {
        process.stdout.write(
            `Kimi Code ${next} is available (you have ${version}). Run: npm install -g @moonshot-ai/kimi-code@${next}\n`
        );
        process.exit(0);
    }

    writeFileSync(join(state, 'version'), next);
    process.stdout.write(`Updated @moonshot-ai/kimi-code to ${next}. Restart the CLI to use the new version.\n`);
    process.exit(0);
}

/**
 * `qwen update`: it never asks. With nothing newer it says so; a standalone install downloads the release and says it is done; any other prints the package manager's command
 * and changes nothing, exit 0 (`update-*.js` of Qwen Code 0.29.2: "Run the following to update:" and the command; the line before it is shaped after the source).
 */
function qwenUpdate() {
    const next = read('next-version');

    if (!next || next === version) {
        process.stdout.write(`Qwen Code ${version} is up to date!\n`);
        process.exit(0);
    }

    process.stdout.write(`Qwen Code update available! ${version} -> ${next}\n`);

    if (existsSync(join(state, 'standalone'))) {
        process.stdout.write('Downloading update...\n');
        writeFileSync(join(state, 'version'), next);
        process.stdout.write('Update successful! The new version will be used on your next run.\n');
    } else {
        process.stdout.write(`Run the following to update:\n  npm install -g @qwen-code/qwen-code@${next}\n`);
    }

    process.exit(0);
}

const [first] = args;

if (first === '--version' || first === '-V' || first === '-v') {
    process.stdout.write(`${version}\n`);
} else if (kind === 'kimi' && first === 'acp') {
    serve();
} else if (kind === 'kimi' && first === 'login') {
    await kimiLogin();
} else if (kind === 'kimi' && (first === 'update' || first === 'upgrade')) {
    kimiUpdate();
} else if (kind === 'qwen' && first === '--acp') {
    serve();
} else if (kind === 'qwen' && first === 'update') {
    qwenUpdate();
} else {
    process.stderr.write(`fake ${kind}: unexpected arguments ${args.join(' ')}\n`);
    process.exit(2);
}
