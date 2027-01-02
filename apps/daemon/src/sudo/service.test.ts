import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { ROUTES, SUDO_INVALID_PASSWORD_REASON } from '@clowdy/protocol';

import { cleanTempDirs, startHarness, tempDir, waitFor } from '../../test/helpers';
import { memberActor } from '../actor';
import { runCli, tryNonInteractiveSudo } from '../cli/clowdy';
import { CLI_ENTRY, installShim } from '../cli/shim';
import { createRoutes } from '../http/routes';
import { parseSudoInvocation, SUDO_CHANNEL_STDIN, SUDO_CHANNEL_STDOUT, SUDO_FLOW_WINDOW_BYTES } from './parse';
import { findRealSudo, PromptMarkerFilter, SudoService, verifyTrustedSudoBinary } from './service';

afterAll(cleanTempDirs);

const services: SudoService[] = [];

afterEach(() => {
    for (const service of services.splice(0)) service.stop();
});

function track(service: SudoService): SudoService {
    services.push(service);
    return service;
}

describe('findRealSudo & verifyTrustedSudoBinary', () => {
    test.skipIf(process.platform === 'win32')(
        'rejects non-setuid and group/world-writable sudo binaries and ignores PATH spoofing',
        () => {
            const root = tempDir('sudo-trust');
            const spoofDir = join(root, 'spoof');
            mkdirSync(spoofDir, { recursive: true });

            const nonSetuid = join(spoofDir, 'sudo');
            writeFileSync(nonSetuid, '#!/bin/sh\necho spoof\n', { mode: 0o755 });
            expect(verifyTrustedSudoBinary(nonSetuid)).toBeUndefined();

            const writableSetuid = join(root, 'writable-sudo');
            writeFileSync(writableSetuid, '#!/bin/sh\necho bad\n', { mode: 0o755 });
            try {
                chmodSync(writableSetuid, 0o4775);
                expect(verifyTrustedSudoBinary(writableSetuid)).toBeUndefined();
            } catch {
                // Non-root hosts may not permit setting setuid.
            }

            if (existsSync('/usr/bin/sudo')) {
                const real = realpathSync('/usr/bin/sudo');
                const st = statSync(real);
                if (st.uid === 0 && (st.mode & 0o4000) !== 0 && (st.mode & 0o022) === 0) {
                    expect(findRealSudo(root, `${spoofDir}${delimiter}/usr/bin`)).toBe(real);
                }
            }
        }
    );
});

describe('PromptMarkerFilter', () => {
    test('strips sudo-rs wrapped prompt [sudo: <marker>] Password: \\n even when split across chunks', async () => {
        const marker = '__CLOWDY_SUDO_PROMPT_deadbeef__';
        let markerCount = 0;
        const out: Uint8Array[] = [];
        const filter = new PromptMarkerFilter(
            Buffer.from(marker, 'utf8'),
            () => {
                markerCount++;
            },
            chunk => {
                out.push(new Uint8Array(chunk));
            }
        );

        // Split `[sudo: <marker>] Password: \n` across awkward chunk boundaries!
        const chunks = [
            'early-warn\n[sud',
            'o: __CLOWDY_SUDO_',
            'PROMPT_deadbeef__] Pass',
            'word: ',
            '\nactual-stderr\n',
        ];
        for (const piece of chunks) {
            await filter.push(Buffer.from(piece, 'utf8'));
        }
        await filter.flush();

        expect(markerCount).toBe(1);
        expect(new TextDecoder().decode(Buffer.concat(out))).toBe('early-warn\nactual-stderr\n');
    });

    test('strips bare GNU/macOS <marker> with optional \\r\\n and preserves subsequent stderr', async () => {
        const marker = '__CLOWDY_SUDO_PROMPT_01234567__';
        let markerCount = 0;
        const out: Uint8Array[] = [];
        const filter = new PromptMarkerFilter(
            Buffer.from(marker, 'utf8'),
            () => {
                markerCount++;
            },
            chunk => {
                out.push(new Uint8Array(chunk));
            }
        );

        await filter.push(Buffer.from('__CLOWDY_SUDO_PROMPT_0123', 'utf8'));
        await filter.push(Buffer.from('4567__\r', 'utf8'));
        await filter.push(Buffer.from('\nreal-error\n', 'utf8'));
        await filter.flush();

        expect(markerCount).toBe(1);
        expect(new TextDecoder().decode(Buffer.concat(out))).toBe('real-error\n');
    });
});

describe('tryNonInteractiveSudo', () => {
    test.skipIf(process.platform === 'win32')(
        'falls through on GNU and sudo-rs password refusals and completes directly on NOPASSWD',
        async () => {
            const root = tempDir('sudo-ni');
            const mkFake = (name: string, body: string) => {
                const path = join(root, name);
                writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
                return path;
            };
            const gnuNeedsPw = mkFake('gnu-pw', 'echo "sudo: a password is required" >&2; exit 1');
            const rsNeedsPw = mkFake('rs-pw', 'echo "sudo-rs: interactive authentication is required" >&2; exit 1');
            const nopassOk = mkFake('nopass-ok', 'echo "real-stderr-note" >&2; exit 0');

            const stderrLines: string[] = [];
            const io = {
                env: { PATH: process.env.PATH },
                fetch,
                readText: () => '',
                stdout: () => {},
                stderr: (text: string) => {
                    stderrLines.push(text);
                },
            };
            const parsed = parseSudoInvocation(['apt-get', 'update'], root)!;

            // GNU refusal is discarded and returns { ran: false }.
            expect(await tryNonInteractiveSudo(gnuNeedsPw, parsed, io)).toEqual({ ran: false });
            expect(stderrLines).toEqual([]);

            // sudo-rs refusal is discarded and returns { ran: false }.
            expect(await tryNonInteractiveSudo(rsNeedsPw, parsed, io)).toEqual({ ran: false });
            expect(stderrLines).toEqual([]);

            // NOPASSWD command runs directly and flushes its stderr.
            expect(await tryNonInteractiveSudo(nopassOk, parsed, io)).toEqual({ ran: true, exitCode: 0 });
            expect(stderrLines).toEqual(['real-stderr-note']);
        }
    );
});

describe('SudoService', () => {
    test('wrong password is never cached, returns 403 invalid_password, and keeps request open for retry', async () => {
        const dataDir = tempDir('sudo-wrong');
        let announced = 0;
        const validated: string[] = [];
        const executed: Array<{ command: string[]; password: string }> = [];

        const sudo = track(
            new SudoService({
                dataDir,
                announce: () => {
                    announced++;
                },
                validatePassword: async password => {
                    validated.push(password);
                    return password === 'correct-pass';
                },
                runSudo: async (invocation, password) => {
                    executed.push({ command: invocation.commandArgs, password });
                    return { exitCode: 0, stdout: 'installed\n', stderr: '' };
                },
            })
        );

        const carriedPromise = sudo.carry({
            scopeKey: 'chat:cht_1',
            origin: { kind: 'chat', id: 'cht_1', title: 'Setup Linux' },
            args: ['apt-get', 'update'],
            cwd: dataDir,
        });

        await waitFor(() => sudo.listRequests().length === 1, 'pending sudo request');
        const req = sudo.listRequests()[0]!;
        expect(req.command).toBe('sudo apt-get update');
        expect(req.targetUser).toBe('root');
        expect(req.origin).toEqual({ kind: 'chat', id: 'cht_1', title: 'Setup Linux' });
        expect(req.remember).toEqual(['once', 'session']);
        expect(announced).toBe(1);

        await expect(
            sudo.answer(req.id, { allow: true, password: 'wrong-pass', remember: 'session' })
        ).rejects.toMatchObject({
            name: 'ForbiddenError',
            code: 'unauthorized',
            message: 'Incorrect password',
            details: { reason: SUDO_INVALID_PASSWORD_REASON },
        });

        expect(validated).toEqual(['wrong-pass']);
        expect(executed).toHaveLength(0);
        expect(sudo.listRequests()).toHaveLength(1);
        expect(sudo.hasCachedScope('chat:cht_1')).toBe(false);

        await expect(
            sudo.answer(req.id, { allow: true, password: 'correct-pass', remember: 'session' })
        ).resolves.toEqual({ ok: true });

        const result = await carriedPromise;
        expect(result).toEqual({ carried: true, exitCode: 0, stdout: 'installed\n', stderr: '' });
        expect(sudo.listRequests()).toHaveLength(0);
        expect(sudo.hasCachedScope('chat:cht_1')).toBe(true);
        expect(executed).toEqual([{ command: ['apt-get', 'update'], password: 'correct-pass' }]);
        expect(announced).toBe(2);

        const second = await sudo.carry({
            scopeKey: 'chat:cht_1',
            origin: { kind: 'chat', id: 'cht_1' },
            args: ['apt-get', 'install', '-y', 'jq'],
            cwd: dataDir,
        });
        expect(second).toEqual({ carried: true, exitCode: 0, stdout: 'installed\n', stderr: '' });
        expect(sudo.listRequests()).toHaveLength(0);
        expect(validated).toEqual(['wrong-pass', 'correct-pass', 'correct-pass']);
        expect(executed).toHaveLength(2);
    });

    test('restricts installer scopes to remember: once only and rejects session remember attempts', async () => {
        const dataDir = tempDir('sudo-install-once');
        const sudo = track(
            new SudoService({
                dataDir,
                announce: () => {},
                validatePassword: async pw => pw === 'pw',
                runSudo: async () => ({ exitCode: 0, stdout: 'ok\n', stderr: '' }),
            })
        );

        const carryPromise = sudo.carry({
            scopeKey: 'install:browser',
            origin: { kind: 'install', title: 'Install browser' },
            args: ['apt-get', 'update'],
            cwd: dataDir,
        });

        await waitFor(() => sudo.listRequests().length === 1, 'install sudo request');
        const req = sudo.listRequests()[0]!;
        expect(req.remember).toEqual(['once']);

        await expect(sudo.answer(req.id, { allow: true, password: 'pw', remember: 'session' })).rejects.toMatchObject({
            code: 'invalid',
        });
        expect(sudo.hasCachedScope('install:browser')).toBe(false);
        expect(sudo.listRequests()).toHaveLength(1);

        await expect(sudo.answer(req.id, { allow: true, password: 'pw', remember: 'once' })).resolves.toEqual({
            ok: true,
        });
        expect(await carryPromise).toEqual({ carried: true, exitCode: 0, stdout: 'ok\n', stderr: '' });
        expect(sudo.hasCachedScope('install:browser')).toBe(false);
    });

    test('refuses non-existent working directory or file cwd before prompting', async () => {
        const dataDir = tempDir('sudo-cwd');
        const notDir = join(dataDir, 'file.txt');
        writeFileSync(notDir, 'hello');

        const sudo = track(
            new SudoService({
                dataDir,
                announce: () => {},
                validatePassword: async () => true,
                runSudo: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
            })
        );

        await expect(
            sudo.carry({
                scopeKey: 'chat:cwd',
                origin: { kind: 'chat', id: 'cwd' },
                args: ['id'],
                cwd: join(dataDir, 'does-not-exist'),
            })
        ).rejects.toMatchObject({ code: 'invalid', message: 'Working directory does not exist' });

        await expect(
            sudo.carry({
                scopeKey: 'chat:cwd',
                origin: { kind: 'chat', id: 'cwd' },
                args: ['id'],
                cwd: notDir,
            })
        ).rejects.toMatchObject({ code: 'invalid', message: 'Working directory does not exist' });

        expect(sudo.listRequests()).toHaveLength(0);
    });

    test('distinguishes timeout (503), not-in-sudoers (sudo-rs), and wrong password (403 invalid_password)', async () => {
        const dataDir = tempDir('sudo-classify');
        const binDir = join(dataDir, 'bin');
        mkdirSync(binDir, { recursive: true });

        const sudoRsRefusal = join(binDir, 'sudo');
        writeFileSync(
            sudoRsRefusal,
            [
                '#!/bin/sh',
                'if [ "$#" -eq 1 ] && [ "$1" = "-k" ]; then exit 0; fi',
                "echo \"I'm sorry, testuser. I'm afraid I can't do that\" >&2",
                'exit 1',
                '',
            ].join('\n'),
            { mode: 0o755 }
        );

        const sudoRs = track(
            new SudoService({
                dataDir,
                announce: () => {},
                sudoPath: sudoRsRefusal,
            })
        );
        const rsPromise = sudoRs.carry({
            scopeKey: 'chat:sudors',
            origin: { kind: 'chat', id: 'sudors' },
            args: ['id'],
            cwd: dataDir,
        });
        await waitFor(() => sudoRs.listRequests().length === 1, 'sudo-rs refusal request');
        const rsId = sudoRs.listRequests()[0]!.id;
        const rsErr = await sudoRs
            .answer(rsId, { allow: true, password: 'pw', remember: 'once' })
            .catch((e: unknown) => e);
        expect(rsErr).toMatchObject({
            name: 'ForbiddenError',
            code: 'unauthorized',
            message: 'This account is not allowed to run sudo',
        });
        expect((rsErr as { details?: unknown }).details).toBeUndefined();
        expect(sudoRs.listRequests()).toHaveLength(0);
        expect(await rsPromise).toEqual({
            carried: true,
            exitCode: 1,
            stdout: '',
            stderr: 'sudo: this account is not allowed to run sudo\n',
        });

        let mode: 'timeout' | 'invalid_password' = 'timeout';
        const sudo = track(
            new SudoService({
                dataDir,
                announce: () => {},
                validatePassword: async () => ({ status: mode }),
                runSudo: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
            })
        );

        const carryPromise = sudo.carry({
            scopeKey: 'chat:cls',
            origin: { kind: 'chat', id: 'cls' },
            args: ['id'],
            cwd: dataDir,
        });
        await waitFor(() => sudo.listRequests().length === 1, 'pending request');
        const id = sudo.listRequests()[0]!.id;

        await expect(sudo.answer(id, { allow: true, password: 'pw', remember: 'once' })).rejects.toMatchObject({
            code: 'unavailable',
            message: 'Timed out verifying sudo password',
        });
        expect(sudo.listRequests()).toHaveLength(1);

        mode = 'invalid_password';
        await expect(sudo.answer(id, { allow: true, password: 'pw', remember: 'once' })).rejects.toMatchObject({
            name: 'ForbiddenError',
            details: { reason: SUDO_INVALID_PASSWORD_REASON },
        });
        expect(sudo.listRequests()).toHaveLength(1);
        await sudo.answer(id, { allow: false });
        await carryPromise;
    });

    test('pre-validates cached password BEFORE spawning command or pumping large stdin', async () => {
        const dataDir = tempDir('sudo-preval');
        let activePassword = 'old-password';
        const spawnedWith: string[] = [];
        let readyCount = 0;

        const sudo = track(
            new SudoService({
                dataDir,
                announce: () => {},
                validatePassword: async password =>
                    password === activePassword ? { status: 'ok', prompted: true } : { status: 'invalid_password' },
                runSudo: async (_invocation, password, _signal, stream) => {
                    spawnedWith.push(password);
                    let receivedBytes = 0;
                    const done = Promise.withResolvers<void>();
                    stream?.attachStdin?.({
                        write(chunk) {
                            receivedBytes += chunk.byteLength;
                        },
                        end() {
                            done.resolve();
                        },
                    });
                    stream?.onReady();
                    if (stream?.attachStdin) await done.promise;
                    await stream?.onStdout(Buffer.from(`bytes:${receivedBytes}\n`));
                    return 0;
                },
            })
        );

        const first = sudo.carry({
            scopeKey: 'chat:preval',
            origin: { kind: 'chat', id: 'preval' },
            args: ['tee', '/tmp/x'],
            cwd: dataDir,
        });
        await waitFor(() => sudo.listRequests().length === 1, 'initial prompt');
        await sudo.answer(sudo.listRequests()[0]!.id, { allow: true, password: 'old-password', remember: 'session' });
        await first;
        expect(spawnedWith).toEqual(['old-password']);

        activePassword = 'new-password';
        const threeMb = new Uint8Array(3 * 1024 * 1024).fill(0x61);
        const stdoutChunks: Uint8Array[] = [];

        const second = sudo.carryStream(
            {
                scopeKey: 'chat:preval',
                origin: { kind: 'chat', id: 'preval' },
                args: ['tee', '/tmp/big'],
                cwd: dataDir,
            },
            {
                onReady() {
                    readyCount++;
                },
                onStdout(chunk) {
                    stdoutChunks.push(chunk);
                },
                onStderr() {},
                attachStdin(sink) {
                    queueMicrotask(() => {
                        void sink.write(threeMb);
                        void sink.end();
                    });
                    return () => {};
                },
            }
        );

        await waitFor(() => sudo.listRequests().length === 1, 'prompt after pre-validation eviction');
        expect(sudo.hasCachedScope('chat:preval')).toBe(false);
        expect(spawnedWith).toEqual(['old-password']);
        expect(readyCount).toBe(0);

        await sudo.answer(sudo.listRequests()[0]!.id, { allow: true, password: 'new-password', remember: 'session' });
        expect(await second).toEqual({ carried: true, exitCode: 0 });
        expect(spawnedWith).toEqual(['old-password', 'new-password']);
        expect(readyCount).toBe(1);
        expect(new TextDecoder().decode(Buffer.concat(stdoutChunks))).toBe(`bytes:${threeMb.byteLength}\n`);
    });

    test('settles expired request even when validatePassword throws after expiry', async () => {
        const dataDir = tempDir('sudo-expiry-race');
        const gate = Promise.withResolvers<void>();

        const sudo = track(
            new SudoService({
                dataDir,
                announce: () => {},
                requestTimeoutMs: 30,
                validatePassword: async () => {
                    await gate.promise;
                    throw new Error('sudo validation crashed');
                },
                runSudo: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
            })
        );

        const carryPromise = sudo.carry({
            scopeKey: 'chat:race',
            origin: { kind: 'chat', id: 'race' },
            args: ['id'],
            cwd: dataDir,
        });
        await waitFor(() => sudo.listRequests().length === 1, 'pending request');
        const id = sudo.listRequests()[0]!.id;

        const answerPromise = sudo.answer(id, { allow: true, password: 'pw', remember: 'once' });
        await Bun.sleep(60);
        gate.resolve();

        await expect(answerPromise).rejects.toThrow('sudo validation crashed');
        expect(sudo.listRequests()).toHaveLength(0);
        expect(await carryPromise).toEqual({
            carried: true,
            exitCode: 1,
            stdout: '',
            stderr: 'sudo: approval timed out\n',
        });
    });

    test('actively evicts cached RAM passwords via timer when sessionTtlMs elapses', async () => {
        const dataDir = tempDir('sudo-active-evict');
        const sudo = track(
            new SudoService({
                dataDir,
                announce: () => {},
                sessionTtlMs: 40,
                validatePassword: async () => true,
                runSudo: async () => ({ exitCode: 0, stdout: 'ok\n', stderr: '' }),
            })
        );

        const first = sudo.carry({
            scopeKey: 'chat:evict',
            origin: { kind: 'chat', id: 'evict' },
            args: ['id'],
            cwd: dataDir,
        });
        await waitFor(() => sudo.listRequests().length === 1, 'pending request');
        await sudo.answer(sudo.listRequests()[0]!.id, { allow: true, password: 'pw', remember: 'session' });
        await first;

        expect(sudo.hasCachedScope('chat:evict')).toBe(true);
        await waitFor(() => !sudo.hasCachedScope('chat:evict'), 'active RAM cache eviction');
        expect(sudo.hasCachedScope('chat:evict')).toBe(false);
    });

    test('agent run exits waiting_user and returns to running cleanly on denied AND expired sudo requests', async () => {
        const dataDir = tempDir('sudo-wait-restore');
        const customSudo = track(
            new SudoService({
                dataDir,
                announce: () => {},
                requestTimeoutMs: 60,
                validatePassword: async pw => pw === 'ok-pw',
                runSudo: async () => ({ exitCode: 0, stdout: 'ok\n', stderr: '' }),
            })
        );
        const h = await startHarness({}, { sudo: customSudo });
        try {
            const run = h.daemon.services.runs.createRun({
                project: h.personal,
                role: 'orchestrator',
                summary: 'Sudo deny/expire wait test',
            });
            h.daemon.services.runs.setStatus(run.id, 'running');
            const runSignal = h.daemon.services.runs.register(run.id);

            try {
                const deniedCall = customSudo.carry({
                    scopeKey: `run:${run.id}`,
                    origin: { kind: 'chat', title: 'Agent chat' },
                    args: ['apt-get', 'update'],
                    cwd: dataDir,
                    signal: runSignal,
                    waitForDecision: work =>
                        h.daemon.services.runs.withUserWait(run.id, 'Waiting for sudo approval', runSignal, work),
                });

                await waitFor(() => customSudo.listRequests().length === 1, 'pending deny request');
                expect(h.run(run.id).status).toBe('waiting_user');
                expect(h.run(run.id).awaitingUser).toBe(true);

                await customSudo.answer(customSudo.listRequests()[0]!.id, { allow: false });
                expect(await deniedCall).toEqual({
                    carried: true,
                    exitCode: 1,
                    stdout: '',
                    stderr: 'sudo: permission denied by user\n',
                });
                expect(h.run(run.id).status).toBe('running');
                expect(h.run(run.id).awaitingUser).toBeUndefined();

                const expiredCall = customSudo.carry({
                    scopeKey: `run:${run.id}`,
                    origin: { kind: 'chat', title: 'Agent chat' },
                    args: ['apt-get', 'upgrade'],
                    cwd: dataDir,
                    signal: runSignal,
                    waitForDecision: work =>
                        h.daemon.services.runs.withUserWait(run.id, 'Waiting for sudo approval', runSignal, work),
                });

                await waitFor(() => customSudo.listRequests().length === 1, 'pending expire request');
                expect(h.run(run.id).status).toBe('waiting_user');

                expect(await expiredCall).toEqual({
                    carried: true,
                    exitCode: 1,
                    stdout: '',
                    stderr: 'sudo: approval timed out\n',
                });
                expect(h.run(run.id).status).toBe('running');
                expect(h.run(run.id).awaitingUser).toBeUndefined();
            } finally {
                h.daemon.services.runs.unregister(run.id);
            }
        } finally {
            await h.stop();
        }
    });

    test.skipIf(process.platform === 'win32')(
        'handles slow PAM login (>500ms before marker without timer cutoff), strips sudo-rs wrapped prompt, and skips password when -v did not prompt',
        async () => {
            const dataDir = tempDir('sudo-slow-pam');
            const binDir = join(dataDir, 'fake-bin');
            const logFile = join(dataDir, 'sudo.log');
            mkdirSync(binDir, { recursive: true });

            const impl = join(binDir, 'sudo-slow.mjs');
            writeFileSync(
                impl,
                `
import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
const log = ${JSON.stringify(logFile)};
appendFileSync(log, 'ARGS:' + args.join(' ') + '|LC_ALL=' + (process.env.LC_ALL || '') + '\\n');
if (args[0] === '-k' && args.length === 1) process.exit(0);

const pIdx = args.indexOf('-p');
const marker = pIdx >= 0 ? args[pIdx + 1] : '';

// PAM / Touch ID no-prompt mode when NO_PROMPT_PAM=1 is set on env.
if (process.env.NO_PROMPT_PAM === '1') {
    if (args[4] === '-v') process.exit(0);
    const raw = Buffer.from(await new Response(Bun.stdin.stream()).arrayBuffer());
    await Bun.write(Bun.stdout, 'NO_PROMPT_STDIN:' + raw.toString('utf8'));
    process.exit(0);
}

// Slow PAM delay (500ms) BEFORE emitting sudo-rs wrapped prompt \`[sudo: <marker>] Password: \` split across chunks!
await Bun.sleep(500);
await Bun.write(Bun.stderr, '[sud');
await Bun.sleep(5);
await Bun.write(Bun.stderr, 'o: ' + marker + '] Pass');
await Bun.sleep(5);
await Bun.write(Bun.stderr, 'word: ');

const reader = Bun.stdin.stream().getReader();
let buf = Buffer.alloc(0);
let nl = -1;
while (nl < 0) {
    const { done, value } = await reader.read();
    if (done) break;
    buf = Buffer.concat([buf, Buffer.from(value)]);
    nl = buf.indexOf(0x0a);
}
const pw = (nl >= 0 ? buf.subarray(0, nl) : buf).toString('utf8');
// sudo-rs emits a trailing newline after reading the password.
await Bun.write(Bun.stderr, '\\n');
if (pw !== 'hunter2-secret') {
    await Bun.write(Bun.stderr, 'Sorry, try again.\\n');
    process.exit(1);
}
if (args[4] === '-v') {
    reader.releaseLock();
    process.exit(0);
}
const restChunks = nl >= 0 ? [buf.subarray(nl + 1)] : [];
for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    restChunks.push(Buffer.from(value));
}
reader.releaseLock();
const dd = args.indexOf('--');
const cmd = dd >= 0 ? args.slice(dd + 1) : [];
const callerStdin = Buffer.concat(restChunks).toString('utf8');
await Bun.write(Bun.stdout, 'RAN:' + cmd.join(' ') + '|STDIN=' + callerStdin + '|FOO=' + (process.env.FOO || '') + '\\n');
await Bun.write(Bun.stderr, 'real-err\\n');
process.exit(0);
`,
                { mode: 0o644 }
            );
            const fakeSudo = join(binDir, 'sudo');
            writeFileSync(fakeSudo, `#!/bin/sh\nexec '${process.execPath}' --no-env-file '${impl}' "$@"\n`, {
                mode: 0o755,
            });

            // 1. Slow PAM login (500ms before prompt during BOTH -v and command exec) + sudo-rs wrapped prompt stripping!
            const sudo = track(
                new SudoService({
                    dataDir,
                    announce: () => {},
                    sudoPath: fakeSudo,
                })
            );
            const outChunks: Uint8Array[] = [];
            const errChunks: Uint8Array[] = [];
            const slowCall = sudo.carryStream(
                {
                    scopeKey: 'chat:slow',
                    origin: { kind: 'chat', id: 'slow' },
                    args: ['--preserve-env=FOO', 'my-cmd'],
                    cwd: dataDir,
                    preservedEnv: { FOO: 'caller-val', CLOWDY_SUDO_AUTH: 'blocked', LD_PRELOAD: 'blocked' },
                },
                {
                    onReady() {},
                    onStdout(chunk) {
                        outChunks.push(chunk);
                    },
                    onStderr(chunk) {
                        errChunks.push(chunk);
                    },
                    attachStdin(sink) {
                        void sink.write(Buffer.from('piped-after-500ms'));
                        void sink.end();
                        return () => {};
                    },
                }
            );
            await waitFor(() => sudo.listRequests().length === 1, 'slow pam prompt');
            await sudo.answer(sudo.listRequests()[0]!.id, {
                allow: true,
                password: 'hunter2-secret',
                remember: 'once',
            });
            expect(await slowCall).toEqual({ carried: true, exitCode: 0 });
            expect(new TextDecoder().decode(Buffer.concat(outChunks))).toBe(
                'RAN:my-cmd|STDIN=piped-after-500ms|FOO=caller-val\n'
            );
            // `[sudo: <marker>] Password: \n` was completely stripped — ONLY `real-err\n` remains!
            expect(new TextDecoder().decode(Buffer.concat(errChunks))).toBe('real-err\n');

            // 2. When `-v` succeeds with `prompted: false` (Touch ID / passwordless PAM), password is NEVER written to stdin!
            const prevPam = process.env.NO_PROMPT_PAM;
            process.env.NO_PROMPT_PAM = '1';
            try {
                const pamOut: Uint8Array[] = [];
                const pamCall = sudo.carryStream(
                    {
                        scopeKey: 'chat:noprompt',
                        origin: { kind: 'chat', id: 'noprompt' },
                        args: ['cat'],
                        cwd: dataDir,
                    },
                    {
                        onReady() {},
                        onStdout(chunk) {
                            pamOut.push(chunk);
                        },
                        onStderr() {},
                        attachStdin(sink) {
                            void sink.write(Buffer.from('only-caller-stdin'));
                            void sink.end();
                            return () => {};
                        },
                    }
                );
                await waitFor(() => sudo.listRequests().length === 1, 'pam no-prompt request');
                await sudo.answer(sudo.listRequests()[0]!.id, {
                    allow: true,
                    password: 'hunter2-secret',
                    remember: 'once',
                });
                expect(await pamCall).toEqual({ carried: true, exitCode: 0 });
                const pamText = new TextDecoder().decode(Buffer.concat(pamOut));
                expect(pamText).toBe('NO_PROMPT_STDIN:only-caller-stdin');
                expect(pamText).not.toContain('hunter2-secret');
            } finally {
                if (prevPam === undefined) delete process.env.NO_PROMPT_PAM;
                else process.env.NO_PROMPT_PAM = prevPam;
            }

            const log = readFileSync(logFile, 'utf8');
            expect(log).not.toContain('hunter2-secret');
        }
    );

    test('enforces bidirectional 1 MiB credit-based flow control (out-ack & in-ack)', async () => {
        const dataDir = tempDir('sudo-credits');
        const totalSize = 2 * 1024 * 1024; // 2 MiB (2x the 1 MiB window)

        // 1. Downstream credit control (`out-ack`): daemon MUST pause stdout at 1 MiB when client withholds out-ack!
        const sudo = track(
            new SudoService({
                dataDir,
                announce: () => {},
                validatePassword: async () => ({ status: 'ok', prompted: true }),
                runSudo: async (_invocation, _password, _signal, stream) => {
                    stream?.onReady();
                    const chunk = new Uint8Array(64 * 1024).fill(0x58);
                    for (let i = 0; i < totalSize / chunk.byteLength; i++) {
                        await stream?.onStdout(chunk);
                    }
                    return 0;
                },
            })
        );
        const scope = sudo.registerScope('chat:credits', { kind: 'chat' }, new AbortController().signal);
        try {
            const ws = new WebSocket(scope.url, {
                headers: { authorization: `Bearer ${scope.auth}` },
            } as unknown as string[]);
            ws.binaryType = 'arraybuffer';

            let receivedBytes = 0;
            let exited: number | undefined;
            const opened = Promise.withResolvers<void>();
            const done = Promise.withResolvers<number>();

            ws.addEventListener('open', () => {
                opened.resolve();
                ws.send(JSON.stringify({ type: 'start', args: ['big'], cwd: dataDir }));
            });
            ws.addEventListener('message', event => {
                if (typeof event.data === 'string') {
                    const msg = JSON.parse(event.data) as { type: string; code?: number };
                    if (msg.type === 'ready') ws.send(JSON.stringify({ type: 'stdin-end' }));
                    if (msg.type === 'exit') {
                        exited = msg.code ?? 1;
                        done.resolve(exited);
                    }
                    return;
                }
                const bytes = new Uint8Array(event.data as ArrayBuffer);
                if (bytes[0] === SUDO_CHANNEL_STDOUT) {
                    receivedBytes += bytes.byteLength - 1;
                }
            });

            await opened.promise;
            await waitFor(() => sudo.listRequests().length === 1, 'credit test approval');
            await sudo.answer(sudo.listRequests()[0]!.id, { allow: true, password: 'pw', remember: 'once' });

            // Wait for daemon to fill the 1 MiB credit window, then confirm it PAUSED without sending the full 2 MiB!
            await waitFor(() => receivedBytes >= SUDO_FLOW_WINDOW_BYTES, 'fill 1 MiB credit window');
            await Bun.sleep(60);
            expect(receivedBytes).toBeLessThanOrEqual(SUDO_FLOW_WINDOW_BYTES + 64 * 1024);
            expect(exited).toBeUndefined();

            // Send out-ack for received bytes -> daemon resumes and streams the rest!
            let acked = 0;
            while (exited === undefined) {
                if (receivedBytes > acked) {
                    const delta = receivedBytes - acked;
                    acked = receivedBytes;
                    ws.send(JSON.stringify({ type: 'out-ack', bytes: delta }));
                }
                await Bun.sleep(5);
            }
            expect(await done.promise).toBe(0);
            expect(receivedBytes).toBe(totalSize);
            ws.close();
        } finally {
            scope.dispose();
        }

        // 2. Upstream credit control (`in-ack`): CLI MUST pause stdin pumping at 1 MiB when server withholds in-ack!
        let serverReceivedStdin = 0;
        let serverSawEnd = false;
        let serverWs: { send(msg: string): void; close(): void } | undefined;
        const mockServer = Bun.serve({
            hostname: '127.0.0.1',
            port: 0,
            fetch(req, srv) {
                return srv.upgrade(req) ? undefined : new Response('fail', { status: 400 });
            },
            websocket: {
                open(ws) {
                    serverWs = ws;
                },
                message(ws, msg) {
                    if (typeof msg === 'string') {
                        const parsed = JSON.parse(msg) as { type: string };
                        if (parsed.type === 'start') ws.send(JSON.stringify({ type: 'ready' }));
                        if (parsed.type === 'stdin-end') {
                            serverSawEnd = true;
                            ws.send(JSON.stringify({ type: 'exit', code: 0 }));
                        }
                        return;
                    }
                    const bytes = msg instanceof Uint8Array ? msg : new Uint8Array(msg);
                    if (bytes[0] === SUDO_CHANNEL_STDIN) {
                        serverReceivedStdin += bytes.byteLength - 1;
                    }
                },
            },
        });
        try {
            let chunksProduced = 0;
            const totalChunks = totalSize / (64 * 1024);
            const stdinStream = new ReadableStream<Uint8Array>({
                pull(controller) {
                    if (chunksProduced >= totalChunks) {
                        controller.close();
                        return;
                    }
                    chunksProduced++;
                    controller.enqueue(new Uint8Array(64 * 1024).fill(0x42));
                },
            });

            const cliPromise = runCli(['sudo-carry', 'cat'], {
                env: {
                    CLOWDY_SUDO_URL: `ws://127.0.0.1:${mockServer.port}/sudo-exec`,
                    CLOWDY_SUDO_AUTH: 'tok',
                    CLOWDY_SUDO_TEST_SKIP_NONINTERACTIVE: '1',
                },
                fetch,
                readText: () => '',
                stdout: () => {},
                stderr: () => {},
                stdinStream: () => stdinStream,
            });

            await waitFor(() => serverReceivedStdin >= SUDO_FLOW_WINDOW_BYTES, 'CLI fills 1 MiB upstream window');
            await Bun.sleep(60);
            expect(serverReceivedStdin).toBeLessThanOrEqual(SUDO_FLOW_WINDOW_BYTES + 64 * 1024);
            expect(serverSawEnd).toBe(false);

            let ackedIn = 0;
            while (!serverSawEnd) {
                if (serverReceivedStdin > ackedIn && serverWs) {
                    const delta = serverReceivedStdin - ackedIn;
                    ackedIn = serverReceivedStdin;
                    serverWs.send(JSON.stringify({ type: 'in-ack', bytes: delta }));
                }
                await Bun.sleep(5);
            }
            expect(await cliPromise).toBe(0);
            expect(serverReceivedStdin).toBe(totalSize);
        } finally {
            void mockServer.stop(true);
        }
    });

    test('HTTP routes expose pending requests and answer for both owner and member, returning 403 on wrong password', async () => {
        const dataDir = tempDir('sudo-http');
        let announced = 0;
        const customSudo = track(
            new SudoService({
                dataDir,
                announce: () => {
                    announced++;
                },
                validatePassword: async pw => pw === 'valid-pw',
                runSudo: async invocation => ({
                    exitCode: 0,
                    stdout: `ran ${invocation.commandArgs.join(' ')}\n`,
                    stderr: '',
                }),
            })
        );

        const h = await startHarness({}, { sudo: customSudo });
        try {
            const carried = customSudo.carry({
                scopeKey: 'chat:http',
                origin: { kind: 'chat', id: 'cht_http', title: 'HTTP test' },
                args: ['echo', 'ok'],
                cwd: dataDir,
            });
            await waitFor(() => customSudo.listRequests().length === 1, 'pending http sudo request');

            const listRes = await h.fetch(ROUTES.sudoRequests);
            expect(listRes.status).toBe(200);
            const listed = (await listRes.json()) as Array<{ id: string; command: string }>;
            expect(listed).toHaveLength(1);
            expect(listed[0]!.command).toBe('sudo echo ok');
            const requestId = listed[0]!.id;

            const memberRoutes = createRoutes({
                services: h.daemon.services,
                actorOf: () => memberActor('backend-1', 'member-1', new Set([h.personal.id])),
                startedAt: 0,
                version: 'test',
                shutdown() {},
                keepOpen() {},
            });
            const memberListUrl = new URL(ROUTES.sudoRequests, h.url);
            const memberListRoute = memberRoutes.find(
                route => route.method === 'GET' && route.pattern.test(memberListUrl.pathname)
            )!;
            const memberListRes = await memberListRoute.handle(new Request(memberListUrl), memberListUrl, []);
            expect(memberListRes.status).toBe(200);
            expect(await memberListRes.json()).toHaveLength(1);

            const wrongRes = await h.fetch(ROUTES.sudoAnswer(requestId), {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ allow: true, password: 'nope', remember: 'session' }),
            });
            expect(wrongRes.status).toBe(403);
            expect(await wrongRes.json()).toMatchObject({
                ok: false,
                error: {
                    code: 'unauthorized',
                    message: 'Incorrect password',
                    details: { reason: SUDO_INVALID_PASSWORD_REASON },
                },
            });

            const answerUrl = new URL(ROUTES.sudoAnswer(requestId), h.url);
            const memberAnswerRoute = memberRoutes.find(
                route => route.method === 'POST' && route.pattern.test(answerUrl.pathname)
            )!;
            const okRes = await memberAnswerRoute.handle(
                new Request(answerUrl, {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ allow: true, password: 'valid-pw', remember: 'once' }),
                }),
                answerUrl,
                [requestId]
            );
            expect(okRes.status).toBe(200);
            expect(await okRes.json()).toEqual({ ok: true });

            expect(await carried).toEqual({
                carried: true,
                exitCode: 0,
                stdout: 'ran echo ok\n',
                stderr: '',
            });
            expect(announced).toBeGreaterThanOrEqual(2);
        } finally {
            await h.stop();
        }
    });

    test.skipIf(process.platform === 'win32')(
        'sudo shim + WebSocket carry handles multi-MB backpressure, broken stdout pipe (EPIPE kills child), -E caller env, deleted cwd, and exit code 86',
        async () => {
            const root = tempDir('sudo-ws-full');
            const dataDir = join(root, 'data');
            const fakeBin = join(root, 'fake-bin');
            const nonRootBin = join(root, 'non-root-bin');
            const killedMarker = join(root, 'yes-stopped');
            mkdirSync(fakeBin, { recursive: true });
            mkdirSync(nonRootBin, { recursive: true });

            writeFileSync(
                join(nonRootBin, 'id'),
                '#!/bin/sh\nif [ "${1:-}" = "-u" ]; then echo 1000; exit 0; fi\nexec /usr/bin/id "$@"\n',
                { mode: 0o755 }
            );

            const fakeSudoScript = join(fakeBin, 'sudo-impl.mjs');
            writeFileSync(
                fakeSudoScript,
                `
import { writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === '-k' && args.length === 1) process.exit(0);
if (args[0] === '-n' && args[1] === '-v') process.exit(process.env.FAKE_PASSWORDLESS === '1' ? 0 : 1);

if (args[0] === '-k' && args[1] === '-S') {
    const pIdx = args.indexOf('-p');
    const marker = pIdx >= 0 ? args[pIdx + 1] : '';
    await Bun.write(Bun.stderr, '[sudo: ' + marker + '] Password: ');
    const reader = Bun.stdin.stream().getReader();
    let buf = Buffer.alloc(0);
    let nl = -1;
    while (nl < 0) {
        const { done, value } = await reader.read();
        if (done) break;
        buf = Buffer.concat([buf, Buffer.from(value)]);
        nl = buf.indexOf(0x0a);
    }
    const pw = (nl >= 0 ? buf.subarray(0, nl) : buf).toString('utf8');
    await Bun.write(Bun.stderr, '\\n');
    if (pw !== 'stream-pw') {
        await Bun.write(Bun.stderr, 'Sorry, try again.\\n');
        process.exit(1);
    }
    if (args[4] === '-v') {
        reader.releaseLock();
        process.exit(0);
    }
    const dd = args.indexOf('--');
    const cmd = dd >= 0 ? args.slice(dd + 1) : [];

    if (cmd[0] === 'big-binary') {
        reader.releaseLock();
        const size = Number(cmd[1]);
        const chunk = Buffer.alloc(64 * 1024);
        for (let i = 0; i < chunk.length; i++) chunk[i] = i & 0xff;
        let left = size;
        while (left > 0) {
            const take = Math.min(left, chunk.length);
            await Bun.write(Bun.stdout, take === chunk.length ? chunk : chunk.subarray(0, take));
            left -= take;
        }
        process.exit(0);
    }
    if (cmd[0] === 'yes-forever') {
        reader.releaseLock();
        process.on('SIGTERM', () => {
            writeFileSync(${JSON.stringify(killedMarker)}, 'killed');
            process.exit(143);
        });
        const line = Buffer.from('y\\n'.repeat(2048));
        for (;;) {
            try {
                await Bun.write(Bun.stdout, line);
            } catch {
                writeFileSync(${JSON.stringify(killedMarker)}, 'epipe');
                process.exit(141);
            }
            await Bun.sleep(2);
        }
    }
    if (cmd[0] === 'print-env') {
        reader.releaseLock();
        await Bun.write(Bun.stdout, 'MY_VAR=' + (process.env.MY_VAR || '') + '|LEAK=' + (process.env.CLOWDY_SUDO_AUTH || '') + '\\n');
        process.exit(0);
    }
    if (cmd[0] === 'exit86') {
        reader.releaseLock();
        await Bun.write(Bun.stdout, 'ran-exit-86\\n');
        process.exit(86);
    }
    reader.releaseLock();
    await Bun.write(Bun.stdout, 'CARRIED:' + cmd.join(' ') + '\\n');
    process.exit(0);
}
await Bun.write(Bun.stdout, 'NATIVE:' + args.join(' ') + '\\n');
process.exit(0);
`,
                { mode: 0o644 }
            );
            const fakeSudo = join(fakeBin, 'sudo');
            writeFileSync(fakeSudo, `#!/bin/sh\nexec '${process.execPath}' --no-env-file '${fakeSudoScript}' "$@"\n`, {
                mode: 0o755,
            });

            const shim = installShim(dataDir, { runtime: process.execPath, entry: CLI_ENTRY });
            const sudoShim = join(shim.dir, 'sudo');
            const basePath = `${shim.dir}${delimiter}${nonRootBin}${delimiter}${fakeBin}${delimiter}${process.env.PATH ?? '/usr/bin:/bin'}`;

            const sudo = track(
                new SudoService({
                    dataDir,
                    announce: () => {},
                    sudoPath: fakeSudo,
                })
            );
            const scope = sudo.registerScope(
                'chat:ws-full',
                { kind: 'chat', id: 'cht_ws_full', title: 'Streaming chat' },
                new AbortController().signal
            );
            const wsEnv = {
                PATH: basePath,
                CLOWDY_CLI: shim.command,
                CLOWDY_SUDO_URL: scope.url,
                CLOWDY_SUDO_AUTH: scope.auth,
            };

            const runShimBytes = async (
                args: string[],
                extraEnv: Record<string, string | undefined> = {},
                stdinBytes?: Uint8Array
            ) => {
                const proc = Bun.spawn([sudoShim, ...args], {
                    cwd: root,
                    env: { ...wsEnv, ...extraEnv },
                    stdin: stdinBytes ? 'pipe' : 'ignore',
                    stdout: 'pipe',
                    stderr: 'pipe',
                });
                if (stdinBytes && proc.stdin) {
                    proc.stdin.write(stdinBytes);
                    await proc.stdin.flush();
                    proc.stdin.end();
                }
                const [code, stdoutBuf, stderrBuf] = await Promise.all([
                    proc.exited,
                    new Response(proc.stdout).arrayBuffer(),
                    new Response(proc.stderr).arrayBuffer(),
                ]);
                return {
                    code,
                    stdout: new Uint8Array(stdoutBuf),
                    stderr: new TextDecoder().decode(stderrBuf),
                };
            };

            try {
                // 1. -E caller env forwarding + zero leftover sudo-rs prompt text on stderr.
                const envExec = runShimBytes(['-E', 'print-env'], { MY_VAR: 'from-caller-shell' });
                await waitFor(() => sudo.listRequests().length === 1, 'env approval');
                await sudo.answer(sudo.listRequests()[0]!.id, {
                    allow: true,
                    password: 'stream-pw',
                    remember: 'session',
                });
                const envRes = await envExec;
                expect(envRes.code).toBe(0);
                expect(envRes.stderr).toBe('');
                expect(new TextDecoder().decode(envRes.stdout)).toBe('MY_VAR=from-caller-shell|LEAK=\n');

                // 2. Multi-MB (4 MB) raw binary stdout streaming with credit-based flow control + drain.
                const bigSize = 4 * 1024 * 1024;
                const bigRes = await runShimBytes(['big-binary', String(bigSize)]);
                expect(bigRes.code).toBe(0);
                expect(bigRes.stderr).toBe('');
                expect(bigRes.stdout.byteLength).toBe(bigSize);
                const expectedChunk = Buffer.alloc(64 * 1024);
                for (let i = 0; i < expectedChunk.length; i++) expectedChunk[i] = i & 0xff;
                const expectedHash = createHash('sha256');
                for (let i = 0; i < bigSize / expectedChunk.length; i++) expectedHash.update(expectedChunk);
                expect(createHash('sha256').update(bigRes.stdout).digest('hex')).toBe(expectedHash.digest('hex'));

                // 3. Broken stdout pipe (`sudo yes-forever | head -n 1`) exits quickly and kills daemon child.
                const pipeProc = Bun.spawn(['/bin/sh', '-c', `'${sudoShim}' yes-forever | head -n 1`], {
                    cwd: root,
                    env: wsEnv,
                    stdout: 'pipe',
                    stderr: 'pipe',
                });
                const [pipeCode, pipeOut] = await Promise.all([pipeProc.exited, new Response(pipeProc.stdout).text()]);
                expect(pipeCode).toBe(0);
                expect(pipeOut).toBe('y\n');
                await waitFor(() => existsSync(killedMarker), 'sudo child killed on broken stdout pipe');

                // 4. Exit code 86 preserved without native re-exec.
                const exit86 = await runShimBytes(['exit86']);
                expect(exit86.code).toBe(86);
                expect(new TextDecoder().decode(exit86.stdout)).toBe('ran-exit-86\n');

                // 5. Deleted cwd in CLI handled cleanly with exit 1 instead of crashing.
                const deletedDir = join(root, 'gone-dir');
                mkdirSync(deletedDir);
                const savedCwd = process.cwd();
                process.chdir(deletedDir);
                rmSync(deletedDir, { recursive: true, force: true });
                const stderrLines: string[] = [];
                try {
                    const code = await runCli(['sudo-carry', 'id'], {
                        env: wsEnv,
                        fetch,
                        readText: () => '',
                        stdout: () => {},
                        stderr: text => {
                            stderrLines.push(text);
                        },
                    });
                    expect(code).toBe(1);
                    expect(stderrLines.join('\n')).toContain('current working directory does not exist');
                } finally {
                    process.chdir(savedCwd);
                }
            } finally {
                scope.dispose();
            }
        }
    );
});
