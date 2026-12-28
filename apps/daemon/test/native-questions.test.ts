import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { codexWithoutQuestions } from '../src/providers/codex/questions';
import { cursor } from '../src/providers/cursor';
import { grok } from '../src/providers/grok';
import { hermes } from '../src/providers/hermes';
import { kimi, kimiWithoutQuestions } from '../src/providers/kimi';
import { OPENCODE_ASK_CONFIG, openCodeInstructionsEnv, openCodeWithoutQuestions } from '../src/providers/opencode';

const home = mkdtempSync(join(tmpdir(), 'kimi-home-'));
afterAll(() => rmSync(home, { recursive: true, force: true }));

describe("an agent's own question tool", () => {
    test('Codex: the key joins the configuration that is there', () => {
        const config = (raw?: string) =>
            JSON.parse(codexWithoutQuestions(raw === undefined ? {} : { CODEX_CONFIG: raw })!.CODEX_CONFIG!);
        const off = { experimental_request_user_input: { enabled: false } };
        expect(config()).toEqual({ tools: off });
        expect(config('{"model":"x","tools":{"web_search":true},"tools.view_image":false}')).toEqual({
            model: 'x',
            tools: { web_search: true, view_image: false, ...off },
        });
        expect(codexWithoutQuestions({ CODEX_CONFIG: '[1]' })).toBeUndefined();
    });

    test('OpenCode: the rule comes last, beside the rules that are there and the system prompt', () => {
        const permission = (content?: string) => {
            const env = openCodeWithoutQuestions(content === undefined ? {} : { OPENCODE_CONFIG_CONTENT: content });
            return env && JSON.parse(env.OPENCODE_CONFIG_CONTENT!).permission;
        };
        expect(permission()).toEqual({ question: 'deny' });
        expect(permission('{"permission":"allow"}')).toEqual({ '*': 'allow', question: 'deny' });
        expect(Object.keys(permission('{"permission":{"question":"allow","*":"ask"}}'))).toEqual(['*', 'question']);
        expect(permission('nonsense')).toBeUndefined();

        const all = { action: '*', resource: '*', effect: 'allow' };
        const listed = openCodeWithoutQuestions({ OPENCODE_CONFIG_CONTENT: JSON.stringify({ permissions: [all] }) })!;
        expect(JSON.parse(listed.OPENCODE_CONFIG_CONTENT!).permissions).toEqual([
            all,
            { action: 'question', resource: '*', effect: 'deny' },
        ]);

        const asking = openCodeWithoutQuestions({ OPENCODE_CONFIG_CONTENT: OPENCODE_ASK_CONFIG })!;
        expect(JSON.parse(openCodeInstructionsEnv('/p.md', asking)!.OPENCODE_CONFIG_CONTENT!)).toEqual({
            ...JSON.parse(OPENCODE_ASK_CONFIG),
            permission: { bash: 'ask', shell: 'ask', webfetch: 'ask', question: 'deny' },
            instructions: ['/p.md'],
        });
    });

    test('Kimi: the tools the person switched off stay off', () => {
        const disabled = (env: Record<string, string> = {}) =>
            kimiWithoutQuestions({ KIMI_CODE_HOME: home, ...env })?.KIMI_CODE_TOOLS_DISABLED;
        expect(disabled()).toBe('AskUserQuestion');
        writeFileSync(join(home, 'config.toml'), '[tools]\ndisabled = ["Agent", "mcp__x__*"]\n');
        expect(disabled()).toBe('Agent,mcp__x__*,AskUserQuestion');
        expect(disabled({ KIMI_CODE_TOOLS_DISABLED: 'Bash, AskUserQuestion' })).toBe('Bash,AskUserQuestion');

        const user = join(home, 'user');
        mkdirSync(join(user, '.kimi-code'), { recursive: true });
        writeFileSync(join(user, '.kimi-code', 'config.toml'), '[tools]\ndisabled = ["Bash"]\n');
        expect(kimiWithoutQuestions({ HOME: '/elsewhere', USERPROFILE: user }, 'win32')).toEqual({
            KIMI_CODE_TOOLS_DISABLED: 'Bash,AskUserQuestion',
        });

        writeFileSync(join(home, 'config.toml'), 'not = [toml');
        expect(disabled()).toBeUndefined();
    });

    test('Grok: the session is told', () => {
        expect(grok.spec.sessionMeta).toEqual({ askUserQuestion: false });
    });

    test('Cursor, Kimi and Hermes: a question that comes as a permission request is dismissed, a real one is not', () => {
        const allow = { optionId: 'a', name: 'A', kind: 'allow_once' as const };
        const skip = { optionId: '__ask_question_skip__', name: 'Skip', kind: 'reject_once' as const };
        const command = { toolCall: { toolCallId: 'call-1', title: 'ls' }, options: [allow] };
        for (const { spec } of [cursor, kimi, hermes]) expect(spec.cancelPermissionRequest?.(command)).toBe(false);

        expect(cursor.spec.cancelPermissionRequest?.({ ...command, options: [allow, skip] })).toBe(true);
        expect(
            kimi.spec.cancelPermissionRequest?.({ ...command, toolCall: { toolCallId: 'q', title: 'AskUserQuestion' } })
        ).toBe(true);
        expect(hermes.spec.cancelPermissionRequest?.({ ...command, toolCall: { toolCallId: 'clarify-1' } })).toBe(true);
    });
});
