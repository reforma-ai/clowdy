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

test('ask_user strips trailing "(Recommended)" text from labels and marks recommended: true', async () => {
    let captured: unknown;
    const tool = askUserTool(
        {
            directQuestionDefault: true,
            pauseQuestion: (_runId: string, payload: unknown) => {
                captured = payload;
            },
        } as unknown as ToolDeps,
        { id: 'run' } as Run
    );
    await tool
        .execute(
            {
                questions: [
                    {
                        id: 'pick',
                        prompt: 'Choose one',
                        options: [
                            { id: 'direct', label: 'Direct SSH (Recommended)', recommended: true },
                            { id: 'paired', label: 'Paired host (recommended)' },
                        ],
                    },
                ],
            },
            AbortSignal.abort(),
            true
        )
        .catch(() => undefined);
    expect(captured).toMatchObject({
        recommended: 'direct',
        options: [
            { id: 'direct', label: 'Direct SSH', recommended: true },
            { id: 'paired', label: 'Paired host', recommended: true },
        ],
    });
});

test('ask_user preserves optional question label and rejects blank or multiline labels', async () => {
    let captured: unknown;
    const tool = askUserTool(
        {
            directQuestionDefault: true,
            pauseQuestion: (_runId: string, payload: unknown) => {
                captured = payload;
            },
        } as unknown as ToolDeps,
        { id: 'run' } as Run
    );
    await tool
        .execute(
            {
                questions: [
                    { id: 'five', label: ' Q5 ', prompt: 'Fifth question', options: [{ id: 'a', label: 'A' }] },
                    { id: 'branch', label: 'Q3c', prompt: 'Branch question', options: [{ id: 'b', label: 'B' }] },
                    { id: 'default', prompt: 'Default label', options: [{ id: 'c', label: 'C' }] },
                ],
            },
            AbortSignal.abort(),
            true
        )
        .catch(() => undefined);

    expect(captured).toMatchObject({
        questions: [
            { id: 'five', label: 'Q5', prompt: 'Fifth question' },
            { id: 'branch', label: 'Q3c', prompt: 'Branch question' },
            { id: 'default', prompt: 'Default label' },
        ],
    });
    expect((captured as { questions: { label?: string }[] }).questions[2]?.label).toBeUndefined();

    for (const invalidLabel of ['   ', 'Q1\nQ2']) {
        await expect(
            tool.execute(
                {
                    questions: [
                        { id: 'bad', label: invalidLabel, prompt: 'Bad label', options: [{ id: 'a', label: 'A' }] },
                    ],
                },
                AbortSignal.abort(),
                true
            )
        ).rejects.toThrow('Invalid input for ask_user');
    }
});

test('ask_user attributes auto-answered replies in its live tool result', async () => {
    const tool = askUserTool(
        {
            directQuestionDefault: false,
            runs: {
                ask: async () => ({
                    words: 'SQLite',
                    files: [],
                    autoAnsweredAfterMinutes: 5,
                }),
            },
        } as unknown as ToolDeps,
        { id: 'run' } as Run
    );
    const result = (await tool.execute(
        {
            questions: [
                {
                    id: 'db',
                    prompt: 'Database?',
                    options: [
                        { id: 'sqlite', label: 'SQLite', recommended: true },
                        { id: 'pg', label: 'Postgres' },
                    ],
                },
            ],
        },
        AbortSignal.abort(),
        false
    )) as { answer: string; answers: Record<string, string> };

    expect(result.answers['Database?']).toBe('SQLite');
    expect(result.answer).toContain('SQLite');
    expect(result.answer).toContain('Auto-answered after 5 minutes');
});

test('ask_user keeps the preview of an option and refuses HTML that is not a plain fragment', async () => {
    let captured: { options: { preview?: string }[] } | undefined;
    const lastCaptured = () => captured;
    const tool = askUserTool(
        {
            directQuestionDefault: true,
            pauseQuestion: (_runId: string, payload: unknown) => {
                captured = payload as typeof captured;
            },
        } as unknown as ToolDeps,
        { id: 'run' } as Run
    );
    const ask = (preview: string) =>
        tool.execute(
            {
                questions: [
                    {
                        id: 'look',
                        prompt: 'Which layout?',
                        options: [
                            { id: 'a', label: 'A', preview },
                            { id: 'b', label: 'B' },
                        ],
                    },
                ],
            },
            AbortSignal.abort(),
            true
        );

    await ask('<div style="color:var(--text)">A</div>').catch(() => undefined);
    expect(lastCaptured()?.options).toEqual([
        { id: 'a', label: 'A', preview: '<div style="color:var(--text)">A</div>' },
        { id: 'b', label: 'B' },
    ] as never);

    await expect(ask('<!DOCTYPE html><html></html>')).rejects.toThrow('must be an HTML fragment');
    await expect(ask('<div><script src="http://x.test/a.js"></script></div>')).rejects.toThrow('cannot load a script');
    await expect(ask('<div><link rel="preconnect" href="http://x.test"></div>')).rejects.toThrow('must not load');
    await expect(ask('```clowdy-preview\n<!DOCTYPE html><html></html>\n```')).rejects.toThrow(
        'must be an HTML fragment'
    );
    await expect(ask('```clowdy-preview\n<div><script src="http://x.test/a.js"></script></div>\n```')).rejects.toThrow(
        'cannot load a script'
    );
    await expect(
        ask('``` clowdy-preview demo\n<div><link rel="preconnect" href="http://x.test"></div>\n```')
    ).rejects.toThrow('must not load');
    await expect(ask('Caption\n\n```clowdy-preview\n<div>A</div>\n```')).rejects.toThrow('must be the entire preview');
    await expect(ask('```clowdy-preview\n<div>A</div>')).rejects.toThrow('must be the entire preview');
    captured = undefined;
    await ask('```clowdy-preview\n<div class="grid grid-cols-3 gap-2">A</div>\n```').catch(() => undefined);
    expect(lastCaptured()?.options[0]?.preview).toBe(
        '```clowdy-preview\n<div class="grid grid-cols-3 gap-2">A</div>\n```'
    );
    captured = undefined;
    await ask('````md\n```clowdy-preview\n<div>example</div>\n```\n````').catch(() => undefined);
    expect(lastCaptured()?.options[0]?.preview).toBe('````md\n```clowdy-preview\n<div>example</div>\n```\n````');
    captured = undefined;
    await ask('```clowdy-ui\n<box gap={2}><title>A</title></box>\n```').catch(() => undefined);
    expect(lastCaptured()?.options[0]?.preview).toBe('```clowdy-ui\n<box gap={2}><title>A</title></box>\n```');
    captured = undefined;
    await ask('<div><style>.a{}</style><script>1</script></div>').catch(() => undefined);
    expect(captured).toBeDefined();
    // Code about a page is not a page.
    captured = undefined;
    await ask('```html\n<script>1</script>\n```').catch(() => undefined);
    expect(captured).toBeDefined();
});
