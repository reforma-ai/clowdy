import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { ProvidersService } from '../src/providers/service';
import { typedCommand } from '../src/terminals/commandLine';
import { TerminalService } from '../src/terminals/service';
import { TerminalSession } from '../src/terminals/session';
import { cleanTempDirs, startHarness, tempDir, testSpec, waitFor } from './helpers';

import type { TerminalInfo } from '@clowdy/protocol';
import type { AgentRegistry } from '../src/engine/acp/registry';
import type { PtySpec } from '../src/terminals/pty';
import type { Shell } from '../src/terminals/shell';
import type { Harness } from './helpers';

afterAll(cleanTempDirs);

const posix = process.platform !== 'win32';
const encoder = new TextEncoder();
const SH: Shell = { file: '/bin/sh', args: [], name: 'sh' };
const shEnv = () => ({ PATH: process.env.PATH, HOME: process.env.HOME, PS1: '$ ' });

describe('the line typed for a login in a terminal', () => {
    const sh: Shell = { file: '/bin/zsh', args: ['-l'], name: 'zsh' };
    const pwsh: Shell = { file: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe', args: ['-NoLogo'], name: 'pwsh' };
    const cmd: Shell = { file: 'C:\\Windows\\System32\\cmd.exe', args: [], name: 'cmd' };

    test('runs the program in place of a posix shell, quoting what needs it', () => {
        expect(typedCommand(sh, '/home/clowdy/.local/bin/pi')).toBe('exec /home/clowdy/.local/bin/pi');
        expect(
            typedCommand(sh, '/home/clowdy/provider-clients/opencode/1.2.3/node_modules/.bin/opencode', [
                'auth',
                'login',
            ])
        ).toBe('exec /home/clowdy/provider-clients/opencode/1.2.3/node_modules/.bin/opencode auth login');
        // A space, a quote, a dollar sign and a semicolon stay inside the one word.
        expect(typedCommand(sh, "/Users/o'neil/Library/Application Support/Clowdy/$x;y/pi", ['--flag=a b'])).toBe(
            "exec '/Users/o'\\''neil/Library/Application Support/Clowdy/$x;y/pi' '--flag=a b'"
        );
        expect(typedCommand({ ...sh, name: 'bash' }, '/bin/x', [''])).toBe("exec /bin/x ''");
        // zsh would turn a word that starts with `=` into a path, so it is quoted; an equals sign inside a word is not.
        expect(typedCommand(sh, '/bin/x', ['=ls', '--port=3000'])).toBe("exec /bin/x '=ls' --port=3000");
    });

    test('names PowerShell and the Command Prompt their own way, and ends the terminal with the program', () => {
        expect(typedCommand(pwsh, 'C:\\Users\\Ann Lee\\AppData\\pi.cmd', ['auth', "it's"])).toBe(
            "& 'C:\\Users\\Ann Lee\\AppData\\pi.cmd' auth 'it''s'; exit"
        );
        expect(typedCommand(pwsh, 'C:\\Tools\\pi.cmd')).toBe('& C:\\Tools\\pi.cmd; exit');
        expect(typedCommand(pwsh, 'C:\\Tools\\pi.cmd', ['@preview'])).toBe("& C:\\Tools\\pi.cmd '@preview'; exit");
        expect(typedCommand(cmd, 'C:\\Users\\Ann Lee\\pi.cmd', ['auth'])).toBe(
            '"C:\\Users\\Ann Lee\\pi.cmd" auth & exit'
        );
        // The Command Prompt expands percent signs even inside quotes and cannot quote a quote.
        expect(() => typedCommand(cmd, 'C:\\100%\\pi.cmd')).toThrow('Command Prompt');
        expect(() => typedCommand(cmd, 'C:\\pi.cmd', ['say "x"'])).toThrow('Command Prompt');
    });

    test('refuses a control character: a newline in a path would type a second line', () => {
        expect(() => typedCommand(sh, '/tmp/a\nrm -rf x/pi')).toThrow('control character');
        expect(() => typedCommand(sh, '/tmp/pi', ['a\rb'])).toThrow('control character');
        expect(() => typedCommand(pwsh, '/tmp/pi\u0000')).toThrow('control character');
    });
});

describe('typing into a shell once it shows its prompt', () => {
    function started() {
        const written: string[] = [];
        let spec: PtySpec | undefined;
        const session = new TerminalSession('trm_test', {
            projectId: 'prj_1',
            folderId: 'fld_1',
            cwd: '/tmp',
            shell: SH,
            env: {},
            cols: 40,
            rows: 10,
        });

        session.start(next => {
            spec = next;

            return {
                pid: 1,
                write: data => void written.push(String(data)),
                resize: () => undefined,
                kill: () => undefined,
            };
        });

        return {
            session,
            written,
            print: (text: string) => spec?.onData(encoder.encode(text)),
            exit: (code: number) => spec?.onExit(code),
        };
    }

    test('waits for the first output and for it to go quiet, then types the line once', async () => {
        const { session, written, print } = started();

        session.typeWhenReady('exec pi\r');
        await Bun.sleep(60);

        // Nothing yet: the shell has printed nothing.
        expect(written).toEqual([]);

        print('last login: today\r\n');
        await Bun.sleep(60);
        print('$ ');
        await Bun.sleep(60);

        // Still printing a moment ago: not yet.
        expect(written).toEqual([]);

        await waitFor(() => written.length > 0 && written, 'the line typed');
        await Bun.sleep(300);

        expect(written).toEqual(['exec pi\r']);
        session.dispose();
    });

    test('types after the longest wait when the shell prints nothing, and not at all once the shell has ended', async () => {
        const silent = started();

        silent.session.typeWhenReady('exec pi\r');
        await waitFor(() => silent.written.length > 0 && silent.written, 'the line typed after the limit', 5000);
        expect(silent.written).toEqual(['exec pi\r']);
        silent.session.dispose();

        const ended = started();

        ended.session.typeWhenReady('exec pi\r');
        ended.print('$ ');
        ended.exit(1);
        await Bun.sleep(400);

        expect(ended.written).toEqual([]);
        ended.session.dispose();
    });
});

describe.skipIf(!posix)('the sign-in terminal of an agent', () => {
    let h: Harness;
    let bin: string;
    let log: string;

    /** A "program" of an agent, which records how it was run and ends with the exit code its own first argument asks for. */
    function program(name: string, body: string): string {
        const path = join(bin, name);

        writeFileSync(path, `#!/bin/sh\n${body}\n`);
        chmodSync(path, 0o755);

        return path;
    }

    function rig(options: { present?: boolean; terminalLogin?: { args: string[] } | null } = {}) {
        const { present = true, terminalLogin = { args: ['auth', 'login'] } } = options;
        // A folder name with a space, as a managed copy under "Application Support" has.
        const managed = join(bin, 'managed copy');

        mkdirSync(managed, { recursive: true });
        writeFileSync(
            join(managed, 'pi'),
            `#!/bin/sh\necho "ran: $@" > "${log}"\necho "pwd: $PWD" >> "${log}"\nexit 3\n`
        );
        chmodSync(join(managed, 'pi'), 0o755);

        const registry = {
            probeTarget: async () => (present ? { program: join(managed, 'pi'), env: {} } : undefined),
            list: async () => [],
            nameOf: (id: string) => (id === 'pi' ? 'Pi' : id),
        } as unknown as AgentRegistry;

        return new ProvidersService({
            registry,
            providers: [{ ...testSpec('pi'), ...(terminalLogin && { terminalLogin }) }],
            announce: () => undefined,
        });
    }

    async function start(providers: ProvidersService) {
        h = await startHarness({}, { providers, terminals: new TerminalService({ shell: () => SH, env: shEnv }) });

        return h;
    }

    beforeEach(() => {
        bin = tempDir('signin-bin');
        log = join(tempDir('signin-log'), 'ran.txt');
    });

    afterEach(() => h?.stop());

    const post = (agent: string, body: Record<string, unknown> = { cols: 80, rows: 24 }) =>
        h.fetch(`/v1/agents/${agent}/sign-in-terminal`, { method: 'POST', body: JSON.stringify(body) });

    test("opens a terminal in the personal space that runs the agent's own program with the login arguments, typed and run", async () => {
        await start(rig());

        const response = await post('pi');
        const info = (await response.json()) as TerminalInfo;

        expect(response.status).toBe(200);
        expect(info).toMatchObject({
            projectId: h.personal.id,
            folderId: h.personal.folders[0].id,
            shell: 'sh',
            state: 'running',
        });
        expect(info.cwd.endsWith('personal')).toBe(true);

        // It ends when the program does, with the program's own exit code, having run what was typed: the whole path of a copy that is on no PATH, in its quotes.
        await waitFor(() => existsSync(log) && readFileSync(log, 'utf8').includes('pwd:'), 'the program to run', 8000);

        const run = readFileSync(log, 'utf8');

        expect(run).toContain('ran: auth login');
        expect(run).toContain('personal');
        await waitFor(
            () => h.daemon.services.terminals.find(info.id)?.state === 'exited',
            'the terminal to end with the program',
            8000
        );
        expect(h.daemon.services.terminals.find(info.id)?.exitCode).toBe(3);
    });

    test('shows the person the line that was typed, quoted for the path with a space', async () => {
        await start(rig());

        // Wide enough that the line does not wrap.
        const info = (await (await post('pi', { cols: 300, rows: 24 })).json()) as TerminalInfo;
        const session = h.daemon.services.terminals.require(info.id);
        let screen = '';

        await session.attach({
            screen: message => void (screen += message.screen),
            output: data => void (screen += new TextDecoder().decode(data)),
            exit: () => undefined,
            gone: () => undefined,
        });
        await waitFor(() => screen.includes('auth login') && screen, 'the typed line on the screen', 8000);

        expect(screen).toContain("managed copy/pi' auth login");
        // Typed after the prompt, so it shows once: with the terminal's own echo of a line typed too early it would show twice.
        expect(screen.split("exec '")).toHaveLength(2);
        expect(screen).toContain("$ exec '");
    });

    test('answers what is wrong in the usual way: no such agent, no terminal login, not installed, a bad size', async () => {
        await start(rig({ present: false }));

        expect((await post('nobody')).status).toBe(404);
        // Not installed or off.
        const missing = await post('pi');

        expect(missing.status).toBe(400);
        expect(((await missing.json()) as { error: { message: string } }).error.message).toContain('not installed');
        expect((await post('pi', { cols: 1, rows: 24 })).status).toBe(400);
        expect((await post('pi', {})).status).toBe(400);
        await h.stop();

        await start(rig({ terminalLogin: null }));

        const none = await post('pi');

        expect(none.status).toBe(400);
        expect(((await none.json()) as { error: { message: string } }).error.message).toContain(
            'no sign-in to run in a terminal'
        );
    });
});
