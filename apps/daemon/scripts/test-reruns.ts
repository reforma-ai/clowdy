import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    renameSync,
    rmSync,
    writeFileSync,
} from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { DOMParser } from '@xmldom/xmldom';

// Keep the journal in this checkout, never in the daemon's data directory.
const root = process.cwd();
const stateDir = resolve(root, '.daemon-test-reruns');
const lock = resolve(stateDir, 'lock');
const journal = resolve(stateDir, 'state.json');
const mode = process.argv[2];

if (mode === 'record' && process.argv.length > 3) {
    console.error('Focused Bun invocation: previous failed-file journal is unchanged');
    const child = Bun.spawn(
        [process.execPath, 'test', '--timeout', '20000', '--parallel=2', ...process.argv.slice(3)],
        {
            stdin: 'inherit',
            stdout: 'inherit',
            stderr: 'inherit',
        }
    );
    process.exit(await child.exited);
}
if ((mode !== 'record' && mode !== 'failed') || process.argv.length !== 3) {
    console.error('Usage: bun scripts/test-reruns.ts record|failed');
    process.exit(1);
}

mkdirSync(stateDir, { recursive: true });
try {
    mkdirSync(lock);
} catch {
    console.error(`Another run may be active or the lock could not be created: ${lock}`);
    process.exit(1);
}

try {
    let pending: string[] = [];
    let unknown = false;
    let startedAt: string | null = null;
    if (existsSync(journal)) {
        const state: unknown = JSON.parse(readFileSync(journal, 'utf8'));
        if (
            !state ||
            typeof state !== 'object' ||
            !('version' in state) ||
            state.version !== 1 ||
            !('pending' in state) ||
            !Array.isArray(state.pending) ||
            ('unknown' in state && typeof state.unknown !== 'boolean') ||
            ('startedAt' in state && state.startedAt !== null && typeof state.startedAt !== 'string') ||
            !state.pending.every(
                (file: unknown) =>
                    typeof file === 'string' &&
                    file.length > 0 &&
                    !isAbsolute(file) &&
                    relative(root, resolve(root, file)) === file &&
                    !file.split(sep).includes('node_modules')
            )
        )
            throw new Error('Invalid previous state; inspect it before removing it');
        pending = [...new Set(state.pending as string[])];
        unknown = 'unknown' in state && state.unknown === true;
        startedAt = 'startedAt' in state && typeof state.startedAt === 'string' ? state.startedAt : null;
    } else if (mode === 'failed') {
        throw new Error('No previous recording exists; run bun run test first');
    }

    const save = () => {
        const temporary = `${journal}.tmp`;
        writeFileSync(temporary, JSON.stringify({ version: 1, pending, unknown, startedAt }, null, 2));
        renameSync(temporary, journal);
    };
    if (mode === 'failed') {
        console.log(
            `Last actual full daemon test execution started: ${startedAt ?? 'time unknown'}. Turbo may have used a cached result since; this journal may not describe the latest command. Rerunning unresolved files is a partial check, not a full verification. Run bun run test for a current full result.`
        );
    }
    if (mode === 'failed' && unknown)
        throw new Error('The last full run could not discover its files; run bun run test again');
    if (mode === 'record') {
        // Invalidate before discovery, so a failed or interrupted discovery cannot expose stale results.
        unknown = true;
        startedAt = new Date().toISOString();
        save();
        // Bun follows symlinks. Refuse them instead of silently omitting tests or
        // traversing outside the checkout, and keep hidden directories excluded.
        const inspect = (directory: string) => {
            for (const entry of readdirSync(directory, { withFileTypes: true })) {
                if (entry.name === 'node_modules') continue;
                if (entry.isSymbolicLink())
                    throw new Error(`Cannot safely discover tests through symlink: ${resolve(directory, entry.name)}`);
                if (entry.isDirectory() && !entry.name.startsWith('.')) inspect(resolve(directory, entry.name));
            }
        };
        inspect(root);
        const glob = new Bun.Glob('**/*{.test,_test,.spec,_spec}.{js,jsx,ts,tsx,mjs,cjs,mts,cts}');
        const files = Array.from(glob.scanSync({ cwd: root, onlyFiles: true, followSymlinks: false, dot: true }))
            .filter(file => {
                const parts = file.split(/[\\/]/);
                return !parts.slice(0, -1).some(part => part.startsWith('.') || part === 'node_modules');
            })
            .map(file => relative(root, resolve(root, file)));
        if (!files.length) throw new Error('No test files discovered');
        pending = [...new Set([...pending, ...files])].sort();
        unknown = false;
        save();
    }
    if (!pending.length) throw new Error('No unresolved files to rerun; this is not a full verification');

    // Every file is unresolved until its own process exits successfully.
    save();
    const queue = [...pending];
    console.log(`${mode === 'record' ? 'Recording run' : 'Partial rerun'}: ${queue.length} files, two processes`);
    async function worker() {
        while (queue.length) {
            const file = queue.shift()!;
            const path = resolve(root, file);
            console.log(`\n--- ${file} ---`);
            if (!existsSync(path)) {
                console.error(`Missing test file: ${file}`);
                continue;
            }
            const reportDir = mkdtempSync(resolve(stateDir, 'report-'));
            const reportPath = resolve(reportDir, 'report.xml');
            try {
                const child = Bun.spawn(
                    [
                        process.execPath,
                        'test',
                        '--timeout',
                        '20000',
                        '--no-orphans',
                        '--reporter=junit',
                        '--reporter-outfile',
                        reportPath,
                        path,
                    ],
                    { cwd: root, stdin: 'ignore', stdout: 'inherit', stderr: 'inherit' }
                );
                const exitCode = await child.exited;
                let complete = false;
                if (exitCode === 0 && existsSync(reportPath)) {
                    try {
                        let malformed = false;
                        const xml = new DOMParser({
                            errorHandler: () => {
                                malformed = true;
                            },
                        }).parseFromString(readFileSync(reportPath, 'utf8'), 'application/xml');
                        const suites = xml.documentElement;
                        const suite = suites?.getElementsByTagName('testsuite').item(0);
                        const reportFile = suite?.getAttribute('file');
                        complete =
                            !malformed &&
                            suites?.tagName === 'testsuites' &&
                            !!reportFile &&
                            resolve(root, reportFile) === path;
                    } catch {
                        // An absent or invalid completion report is not a pass.
                    }
                }
                if (complete) {
                    pending = pending.filter(item => item !== file);
                    save();
                } else {
                    console.error(`Failed or incomplete test file: ${file}`);
                }
            } finally {
                rmSync(reportDir, { recursive: true, force: true });
            }
        }
    }
    const results = await Promise.allSettled([worker(), worker()]);
    const rejected = results.find(result => result.status === 'rejected');
    if (rejected?.status === 'rejected') throw rejected.reason;
    console.log(
        `${mode === 'record' ? 'Recording run' : 'Partial rerun'}: ${pending.length} unresolved files${mode === 'failed' ? ' (not a full verification)' : ''}`
    );
    if (pending.length) process.exitCode = 1;
} catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
} finally {
    rmSync(lock, { recursive: true, force: true });
}
