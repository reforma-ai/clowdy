import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Discovery } from '../src/engine/acp/discovery';
import { AgentRegistry } from '../src/engine/acp/registry';
import { PROVIDERS } from '../src/providers/builtin';
import { OPENCODE_ASK_CONFIG, openCodeInstructionsEnv } from '../src/providers/opencode';

let root: string;
let bin: string;

beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'clowdy-opencode-'));
    bin = join(root, 'bin');
    mkdirSync(bin);
    mkdirSync(join(root, 'home'));
    const path = join(bin, 'opencode');
    writeFileSync(path, '#!/bin/sh\necho "opencode v2.4.3"\n');
    chmodSync(path, 0o755);
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

const registry = () =>
    new AgentRegistry({
        discovery: new Discovery({
            env: { PATH: bin },
            home: join(root, 'home'),
            loginPath: async () => undefined,
            installDirs: [],
        }),
        dataDir: join(root, 'data'),
    });

const start = async (reg: AgentRegistry) => {
    const resolved = await reg.resolve('opencode');
    if (!resolved.ok) throw new Error(resolved.message);
    return resolved.agent;
};

describe('the permission presets of OpenCode', () => {
    test('offers Ask for approval and Full access', async () => {
        const info = (await registry().list()).find(agent => agent.id === 'opencode');

        expect(info?.permissions?.presets.map(preset => preset.id)).toEqual(['ask', 'full']);
    });

    test('ask starts OpenCode with rules that make a shell command, an edit and a fetch raise a request, and puts them to the person', async () => {
        const reg = registry();

        reg.setGlobalPermission('ask');

        const agent = await start(reg);

        expect(agent.permission).toEqual({ preset: 'ask', answer: 'ask' });
        expect(agent.env.OPENCODE_CONFIG_CONTENT).toBe(OPENCODE_ASK_CONFIG);
    });

    test('ask is one `permission` object that names the shell action both ways, because OpenCode 1 refuses the v2 `permissions` list', () => {
        const config = JSON.parse(OPENCODE_ASK_CONFIG);

        expect(config).not.toHaveProperty('permissions');
        expect(config.permission).toEqual({ bash: 'ask', shell: 'ask', webfetch: 'ask' });
        // A file edit is asked of `build` only: a global `edit: ask` would let a request replace the denial of the `plan` agent.
        expect(config.permission).not.toHaveProperty('edit');
        expect(config.agent).toEqual({
            build: { permission: { bash: 'ask', shell: 'ask', edit: 'ask', webfetch: 'ask' } },
        });
    });

    test("full leaves the person's own OpenCode setup alone and allows what it still asks", async () => {
        const reg = registry();

        reg.update('opencode', { permission: 'full' });

        const agent = await start(reg);

        expect(agent.permission).toEqual({ preset: 'full', answer: 'allow' });
        expect(agent.env).not.toHaveProperty('OPENCODE_CONFIG_CONTENT');
    });

    test('a preset OpenCode does not offer is refused', () => {
        expect(() => registry().update('opencode', { permission: 'accept-edits' })).toThrow();
        expect(() => registry().update('opencode', { permission: 'auto' })).toThrow();
    });

    test('a content the person saved for the agent in Advanced wins over the preset', async () => {
        const reg = registry();

        reg.setGlobalPermission('ask');
        reg.update('opencode', { env: { OPENCODE_CONFIG_CONTENT: '{}' } });

        expect((await start(reg)).env.OPENCODE_CONFIG_CONTENT).toBe('{}');
    });

    test('the preset descriptions are phrases without a closing period', () => {
        const provider = PROVIDERS.find(candidate => candidate.spec.id === 'opencode')!;

        for (const preset of provider.permissions!.presets) expect(preset.description).not.toMatch(/\.$/);
    });
});

describe('compacting an OpenCode chat', () => {
    test("the Compact control is on and sends OpenCode's own command", async () => {
        const reg = registry();

        expect(reg.compactCommand('opencode')).toBe('/compact');
        expect((await reg.list()).find(agent => agent.id === 'opencode')?.canCompact).toBe(true);
    });
});

describe('what OpenCode names a chat', () => {
    test('OpenCode has no switch for its own chat titles, and can be chosen to write the titles of other agents', async () => {
        const info = (await registry().list()).find(agent => agent.id === 'opencode');

        // It sends its title as `session_info_update` during the first turn, which the chat takes like any agent's.
        expect(info?.settings?.map(setting => setting.id)).not.toContain('chatTitle');
        expect(info?.chatTitles).toEqual({ selected: false, ownModel: true });
    });
});

describe('the system prompt of OpenCode', () => {
    const FILE = '/data/system-prompts/abc.md';

    test('is named in `instructions` of the content that ask starts it with, after the rules, and nothing else of the content changes', async () => {
        const reg = registry();

        reg.setGlobalPermission('ask');

        const agent = await start(reg);
        const added = agent.systemPromptEnv?.(FILE, agent.env);

        expect(JSON.parse(added!.OPENCODE_CONFIG_CONTENT!)).toEqual({
            ...JSON.parse(OPENCODE_ASK_CONFIG),
            instructions: [FILE],
        });
        expect(Object.keys(added!)).toEqual(['OPENCODE_CONFIG_CONTENT']);
    });

    test('goes on a content the person saved for the agent, and after the instructions it names', async () => {
        const reg = registry();
        reg.update('opencode', {
            env: { OPENCODE_CONFIG_CONTENT: JSON.stringify({ model: 'a/b', instructions: ['/mine.md'] }) },
        });
        const agent = await start(reg);

        expect(JSON.parse(agent.systemPromptEnv!(FILE, agent.env)!.OPENCODE_CONFIG_CONTENT!)).toEqual({
            model: 'a/b',
            instructions: ['/mine.md', FILE],
        });
    });

    test('makes a content of its own when there is none', () => {
        expect(JSON.parse(openCodeInstructionsEnv(FILE, {})!.OPENCODE_CONFIG_CONTENT!)).toEqual({
            instructions: [FILE],
        });
        expect(
            JSON.parse(openCodeInstructionsEnv(FILE, { OPENCODE_CONFIG_CONTENT: ' ' })!.OPENCODE_CONFIG_CONTENT!)
        ).toEqual({
            instructions: [FILE],
        });
    });

    test.each([
        ['text that is not JSON', '{ "model": "a/b", // comment\n}'],
        ['a list', '[]'],
        ['a string', '"x"'],
        ['instructions that are not a list', '{"instructions":"/mine.md"}'],
    ])('is left to the first message when the content is %s', (_name, content) => {
        expect(openCodeInstructionsEnv(FILE, { OPENCODE_CONFIG_CONTENT: content })).toBeUndefined();
    });
});
