import { expect, test } from 'bun:test';

import { askUserTool } from '../src/runs/run-tools';

import type { Run } from '@clowdy/protocol';
import type { ToolDeps } from '../src/runs/tool-kit';

const input = { questions: [{ id: 'pick', prompt: 'Choose', options: [{ id: 'blue', label: 'Blue' }] }] };

test('actual question transport overrides the setting captured before startup', async () => {
    for (const initial of [true, false]) {
        let paused = 0;
        let asked = 0;
        const deps = {
            directQuestionDefault: initial,
            pauseQuestion: () => {
                paused++;
            },
            runs: {
                ask: async () => {
                    asked++;
                    return { words: 'blue', files: [] };
                },
            },
        } as unknown as ToolDeps;
        const tool = askUserTool(deps, { id: 'run' } as Run);
        const signal = AbortSignal.abort();
        await tool.execute(input, signal, true).catch(() => undefined);
        expect(paused).toBe(1);
        await tool.execute(input, signal, false);
        expect(asked).toBe(1);
    }
});

test('pauseQuestion without a transport default keeps durable behavior', async () => {
    let paused = false;
    const tool = askUserTool(
        {
            pauseQuestion: () => {
                paused = true;
            },
        } as unknown as ToolDeps,
        { id: 'run' } as Run
    );
    await tool.execute(input, AbortSignal.abort()).catch(() => undefined);
    expect(paused).toBe(true);
});
