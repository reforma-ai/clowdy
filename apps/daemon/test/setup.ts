import { setDefaultTimeout } from 'bun:test';
import { closeSync, openSync, readSync } from 'node:fs';
import { delimiter, join } from 'node:path';

// Some tests wait on timers and on one another for several seconds, and a small CI runner slows those waits: the default of 5 s ended them mid-wait
// (limits.test.ts, on a loaded machine). A test that really hangs fails after 20 s instead.
// Bun applies this only to the first test file of a run: `bun run test` passes the same limit as `--timeout` so every file gets it.
setDefaultTimeout(20_000);

// Tests run from an agent of a running Clowdy inherit its environment: the daemon's git wrapper first on PATH and the address of its CLI.
// The wrapper runs the first other `git` on PATH, so a test's recording `git` that execs `Bun.which('git')` (the wrapper) would run itself
// again and again until the call times out; and a commit would report to the person's daemon. Tests start from a plain git and no daemon.
const isClowdyGitWrapper = (dir: string): boolean => {
    try {
        const fd = openSync(join(dir, 'git'), 'r');
        const head = Buffer.alloc(200);
        const read = readSync(fd, head, 0, head.length, 0);

        closeSync(fd);

        return head.subarray(0, read).toString('utf8').includes('git hook wrapper of the Clowdy daemon');
    } catch {
        return false;
    }
};

process.env.PATH = (process.env.PATH ?? '')
    .split(delimiter)
    .filter(dir => !isClowdyGitWrapper(dir))
    .join(delimiter);

delete process.env.CLOWDY_CLI_URL;
delete process.env.CLOWDY_CLI_AUTH;
delete process.env.CLOWDY_CLI;
