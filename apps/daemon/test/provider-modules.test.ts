import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { Glob } from 'bun';

const providers = new URL('../src/providers/', import.meta.url).pathname;

/** Every module under `src/providers`, as a path relative to it. */
const modules = [...new Glob('**/*.ts').scanSync(providers)].filter(file => !file.endsWith('.d.ts')).sort();

/** Loads one module as the first and only one of a process of its own: what a module imports that imports `builtin.ts` back shows only here. */
async function load(file: string): Promise<string | undefined> {
    const child = Bun.spawn([process.execPath, '-e', `await import(${JSON.stringify(join(providers, file))})`], {
        stdout: 'ignore',
        stderr: 'pipe',
    });
    const [code, said] = await Promise.all([child.exited, new Response(child.stderr).text()]);

    return code === 0 ? undefined : `${file}: ${said.trim().split('\n').slice(-3).join(' | ')}`;
}

describe('the provider modules', () => {
    // `builtin.ts` lists the providers, and each provider module is imported by it. A module that imports `generate.ts` or `prDescription.ts` (which import `builtin.ts` for
    // `PROVIDERS`) is therefore a cycle, and it fails (`Cannot access 'pi' before initialization`) only when it is the first to be loaded. A test file that imports
    // `providers/pi` first would not load at all, while the daemon, which enters through `builtin.ts`, would run. Those modules take what they need from the leaves
    // `recipe.ts` and `descriptionError.ts`, which import nothing of the providers.
    test('each loads on its own in a fresh process', async () => {
        expect(modules).toEqual(
            expect.arrayContaining([
                'builtin.ts',
                'generate.ts',
                'prDescription.ts',
                'pullRequestRecipe.ts',
                'opencode.ts',
                'opencode-text.ts',
                'pi.ts',
                'pi-text.ts',
                'claude/index.ts',
                'codex/index.ts',
                'cursor/index.ts',
            ])
        );

        const failures: string[] = [];

        // A few at a time: each is a process of its own.
        for (let start = 0; start < modules.length; start += 8) {
            const results = await Promise.all(modules.slice(start, start + 8).map(load));

            failures.push(...results.filter((result): result is string => result !== undefined));
        }

        expect(failures).toEqual([]);
    }, 120_000);
});
