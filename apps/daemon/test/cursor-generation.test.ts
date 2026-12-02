import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { CURSOR_PROMPT_LIMIT, generateWithCursor } from '../src/providers/cursor/generate';
import { TextGeneration } from '../src/providers/generate';

const dirs: string[] = [];
afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function setup(answer: unknown) {
    const dir = mkdtempSync(join(tmpdir(), 'cursor-generate-test-'));
    dirs.push(dir);
    const program = join(dir, 'agent');
    writeFileSync(join(dir, 'answer'), JSON.stringify(answer));
    writeFileSync(
        program,
        `#!/bin/sh\ncat "$CURSOR_CONFIG_DIR/cli-config.json" > '${dir}/config'\nprintf '%s\\n' "$@" > '${dir}/args'\ncat > '${dir}/prompt'\ncat '${dir}/answer'\n`
    );
    chmodSync(program, 0o755);
    return { dir, target: { program, env: { PATH: '/usr/bin:/bin' } } };
}

describe.skipIf(process.platform === 'win32')('Cursor generation', () => {
    test('generates commit text with an isolated config and deny rules', async () => {
        const { dir, target } = setup({
            type: 'result',
            subtype: 'success',
            is_error: false,
            result: 'fix: correct output',
        });
        const writer = new TextGeneration({ target: async () => target, dataDir: dir });
        expect(await writer.run('cursor', 'changed content')).toBe('fix: correct output');
        const args = readFileSync(join(dir, 'args'), 'utf8');
        expect(args).toContain('--mode\nask\n');
        expect(args).toContain('--sandbox\nenabled\n');
        expect(args).not.toContain('--force');
        expect(JSON.parse(readFileSync(join(dir, 'config'), 'utf8')).permissions).toEqual({
            allow: [],
            deny: ['Mcp(*:*)', 'Shell(*)', 'Write(**)', 'WebFetch(*)', 'WebSearch(*)'],
        });
        expect(readFileSync(join(dir, 'prompt'), 'utf8')).toContain('changed content');
    });
    test('rechecks the selection immediately before starting the provider', async () => {
        const { dir, target } = setup({ type: 'result', subtype: 'success', is_error: false, result: 'unused' });
        const writer = new TextGeneration({ target: async () => target, dataDir: dir });
        const changed = new Error('provider changed');
        await expect(
            writer.run('cursor', 'data', {
                beforeStart: () => {
                    throw changed;
                },
            })
        ).rejects.toBe(changed);
        expect(() => readFileSync(join(dir, 'prompt'))).toThrow();
    });
    test('cancels a running provider', async () => {
        const { dir, target } = setup({});
        writeFileSync(target.program, `#!/bin/sh\ntouch '${dir}/started'\nsleep 10\n`);
        const controller = new AbortController();
        const run = generateWithCursor(target, 'data', controller.signal, 10000);
        const outcome = run.then(
            () => 'answered',
            () => 'cancelled'
        );
        for (let i = 0; i < 100 && !existsSync(join(dir, 'started')); i++) await Bun.sleep(10);
        expect(existsSync(join(dir, 'started'))).toBe(true);
        controller.abort();
        expect(await outcome).toBe('cancelled');
    });
    test('rejects a provider error and oversized input', async () => {
        const { target } = setup({ type: 'result', subtype: 'error', is_error: true, result: 'context exceeded' });
        const signal = new AbortController().signal;
        await expect(generateWithCursor(target, 'data', signal, 10000)).rejects.toMatchObject({ reason: 'too_large' });
        await expect(
            generateWithCursor(target, 'x'.repeat(CURSOR_PROMPT_LIMIT + 1), signal, 10000)
        ).rejects.toMatchObject({ reason: 'too_large' });
    });
});
