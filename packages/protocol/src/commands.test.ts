import { describe, expect, test } from 'vitest';

import { MAX_ATTACHMENTS_PER_MESSAGE, MAX_BASE_BRANCH_LENGTH, MAX_SETUP_COMMAND_LENGTH, MAX_SETUP_FILES } from './api';
import { parseBackendWorkspaceBody } from './backendWorkspace';
import {
    commandSchema,
    delegationProfiles,
    delegationSettingsSchema,
    deniedClaudeTools,
    deniedToolNames,
    mergeContext,
    mergeContextPolicy,
    mergeToolDeny,
    removeDelegationRole,
    takeAutopilotProfiles,
    takeDelegation,
} from './commands';
import {
    applyAutopilotLevel,
    applyAutopilotPreset,
    BLOCKED_LABEL,
    chatModeForAutopilotLevel,
    clampAutopilotPolicyForLevel,
    defaultAutopilotPolicy,
    isBlockedLabel,
    labelKey,
    MAX_TASK_REFERENCES,
    minimumAutopilotLevelForPolicy,
    normalizeAutopilotPolicy,
    normalizeAutopilotProfiles,
    preferencesFromAutopilotPolicy,
    promoteAutopilotPolicyLevel,
    resolveAutopilotPolicy,
    resolveAutopilotTriage,
    resolveSpaceAutopilotProfiles,
    toggleAutopilotPolicy,
} from './domain';

const base = { requestId: 'req-00000001' };

describe('chat.send provider handoff', () => {
    const send = { ...base, type: 'chat.send', chatId: 'c1', text: 'Continue' };

    test('requires a destination and an explicit handoff send mode together', () => {
        const sessionHandoff = { engine: 'antigravity', model: 'gemini' };

        expect([
            commandSchema.safeParse({ ...send, mode: 'handoff', sessionHandoff }).success,
            commandSchema.safeParse({ ...send, mode: 'handoff' }).success,
            commandSchema.safeParse({ ...send, mode: 'queue', sessionHandoff }).success,
        ]).toEqual([true, false, false]);
    });

    test('preserves the choice through the remote command tunnel', () => {
        const command = { ...send, mode: 'handoff', sessionHandoff: { engine: 'antigravity' } };

        expect(JSON.parse(parseBackendWorkspaceBody('workspace-command', JSON.stringify(command))!)).toEqual(command);
    });
});

test('chat.send accepts a positive integer idle context threshold', () => {
    const send = { ...base, type: 'chat.send', chatId: 'c1', text: 'Continue' };

    expect(
        [200_000, 0, 3.5].map(
            idleContextThreshold => commandSchema.safeParse({ ...send, idleContextThreshold }).success
        )
    ).toEqual([true, false, false]);
});

describe('agent.maintain installation mode', () => {
    const install = { ...base, type: 'agent.maintain', id: 'codex', action: 'install' };
    test('accepts only the explicit global installation mode', () => {
        expect(commandSchema.safeParse(install).success).toBe(true);
        expect(commandSchema.safeParse({ ...install, mode: 'global' }).success).toBe(true);
        expect(commandSchema.safeParse({ ...install, mode: 'other' }).success).toBe(false);
        expect(commandSchema.safeParse({ ...install, action: 'update', mode: 'global' }).success).toBe(false);
    });
});

describe('chat.send browserContext', () => {
    const send = { ...base, type: 'chat.send', chatId: 'c1', text: 'Hello' };

    test('takes the address and title of the page on show and nothing else', () => {
        const page = { url: 'https://example.com/pricing', title: 'Pricing' };

        expect(commandSchema.safeParse({ ...send, browserContext: page }).success).toBe(true);
        expect(commandSchema.safeParse({ ...send, browserContext: { ...page, title: '' } }).success).toBe(true);
        expect(commandSchema.safeParse({ ...send, browserContext: { ...page, text: 'page text' } }).success).toBe(
            false
        );
        expect(commandSchema.safeParse({ ...send, browserContext: { url: '', title: 'x' } }).success).toBe(false);
        expect(commandSchema.safeParse({ ...send, browserContext: { ...page, title: 'x'.repeat(513) } }).success).toBe(
            false
        );
    });
});

describe('run.answer', () => {
    const answer = { ...base, type: 'run.answer', runId: 'r1', questionId: 'q1' };

    test('takes the words, with files as a message does, and per-question answers', () => {
        expect(commandSchema.safeParse({ ...answer, answer: 'Admins only' }).success).toBe(true);
        expect(commandSchema.safeParse({ ...answer, answer: '', attachmentIds: ['a1'] }).success).toBe(true);
        expect(
            commandSchema.safeParse({
                ...answer,
                answers: {
                    q1: { answer: 'Admins only' },
                    q2: { answer: '', attachmentIds: ['a2'] },
                },
            }).success
        ).toBe(true);
        expect(commandSchema.safeParse(answer).success).toBe(false);
    });

    test('takes no more files than a message does', () => {
        expect(
            commandSchema.safeParse({
                ...answer,
                answer: 'Too many',
                attachmentIds: Array.from({ length: MAX_ATTACHMENTS_PER_MESSAGE + 1 }, (_, index) => `a${index}`),
            }).success
        ).toBe(false);
    });

    test('requires an answer and a note in the dedicated note command', () => {
        const withNote = { ...answer, type: 'run.answerWithNote' };
        const note = { text: '', attachmentIds: ['a1'] };
        expect(commandSchema.safeParse({ ...withNote, answer: 'Admins only' }).success).toBe(false);
        expect(commandSchema.safeParse({ ...withNote, note }).success).toBe(false);
        const command = { ...withNote, answers: { q1: { answer: 'Admins only' } }, note };
        expect(commandSchema.parse(command)).toEqual(command);
    });
});

describe('chat.edit', () => {
    test('takes the chat, the message and the new text, with files when the message carries any', () => {
        expect(
            commandSchema.safeParse({ ...base, type: 'chat.edit', chatId: 'c1', itemId: 'i1', text: 'again' }).success
        ).toBe(true);
        expect(
            commandSchema.safeParse({
                ...base,
                type: 'chat.edit',
                chatId: 'c1',
                itemId: 'i1',
                text: '',
                attachmentIds: ['a1'],
            }).success
        ).toBe(true);
    });

    test('needs the message to name, and at most as many files as a message may carry', () => {
        expect(commandSchema.safeParse({ ...base, type: 'chat.edit', chatId: 'c1', text: 'again' }).success).toBe(
            false
        );
        expect(commandSchema.safeParse({ ...base, type: 'chat.edit', chatId: 'c1', itemId: 'i1' }).success).toBe(false);
        expect(
            commandSchema.safeParse({
                ...base,
                type: 'chat.edit',
                chatId: 'c1',
                itemId: 'i1',
                text: 'x',
                attachmentIds: Array.from({ length: MAX_ATTACHMENTS_PER_MESSAGE + 1 }, (_, index) => `a${index}`),
            }).success
        ).toBe(false);
    });
});

describe('task.create and task.update', () => {
    test('task.create takes the parent as an id', () => {
        expect(
            commandSchema.safeParse({ ...base, type: 'task.create', projectId: 'p1', title: 'Stage 1', parentId: 't1' })
                .success
        ).toBe(true);
        expect(
            commandSchema.safeParse({ ...base, type: 'task.create', projectId: 'p1', title: 'Stage 1' }).success
        ).toBe(true);
        expect(
            commandSchema.safeParse({ ...base, type: 'task.create', projectId: 'p1', title: 'Stage 1', parentId: null })
                .success
        ).toBe(false);
    });

    test('task.update moves a task under a parent with an id and makes it a root again with null', () => {
        expect(commandSchema.safeParse({ ...base, type: 'task.update', taskId: 't2', parentId: 't1' }).success).toBe(
            true
        );
        expect(commandSchema.safeParse({ ...base, type: 'task.update', taskId: 't2', parentId: null }).success).toBe(
            true
        );
        expect(commandSchema.safeParse({ ...base, type: 'task.update', taskId: 't2' }).success).toBe(true);
        expect(commandSchema.safeParse({ ...base, type: 'task.update', taskId: 't2', parentId: 3 }).success).toBe(
            false
        );
    });

    test('the parent survives parsing, and null stays null (it is not the same as leaving it out)', () => {
        const moved = commandSchema.parse({ ...base, type: 'task.update', taskId: 't2', parentId: null });
        const left = commandSchema.parse({ ...base, type: 'task.update', taskId: 't2' });

        expect('parentId' in moved && moved.parentId).toBeNull();
        expect('parentId' in left).toBe(false);
    });
});

describe('task references', () => {
    const reference = { folderId: 'f1', path: '.briefback/remote/research.md' };

    test('task.create and task.update take a list of folder and path pairs', () => {
        expect(
            commandSchema.safeParse({
                ...base,
                type: 'task.create',
                projectId: 'p1',
                title: 'Stage 1',
                references: [reference],
            }).success
        ).toBe(true);
        expect(
            commandSchema.safeParse({ ...base, type: 'task.update', taskId: 't1', references: [reference] }).success
        ).toBe(true);
        expect(commandSchema.safeParse({ ...base, type: 'task.update', taskId: 't1', references: [] }).success).toBe(
            true
        );
    });

    test('a reference needs a folder and a path, and nothing else', () => {
        for (const bad of [
            { path: 'a.md' },
            { folderId: 'f1' },
            { folderId: '', path: 'a.md' },
            { folderId: 'f1', path: '' },
            { folderId: 'f1', path: 'a.md', note: 'x' },
            { kind: 'url', url: '' },
            { kind: 'url', url: 'javascript:alert(1)' },
            { kind: 'url', url: 'https://user:pass@example.com/pr/1' },
            { kind: 'url', url: 'https://example.com', folderId: 'f1' },
            'a.md',
        ]) {
            expect(
                commandSchema.safeParse({ ...base, type: 'task.update', taskId: 't1', references: [bad] }).success
            ).toBe(false);
        }

        for (const good of [
            { folderId: 'f1', path: 'a.md' },
            { kind: 'file', folderId: 'f1', path: 'a.md' },
            { kind: 'url', url: 'https://github.com/reforma-ai/clowdy/pull/42', title: 'PR #42' },
            { kind: 'url', url: 'https://clowdy.app/docs' },
        ]) {
            expect(
                commandSchema.safeParse({ ...base, type: 'task.update', taskId: 't1', references: [good] }).success
            ).toBe(true);
        }
    });

    test('a task holds at most MAX_TASK_REFERENCES of them', () => {
        const many = (count: number) =>
            Array.from({ length: count }, (_, index) => ({ folderId: 'f1', path: `doc-${index}.md` }));

        expect(
            commandSchema.safeParse({
                ...base,
                type: 'task.update',
                taskId: 't1',
                references: many(MAX_TASK_REFERENCES),
            }).success
        ).toBe(true);
        expect(
            commandSchema.safeParse({
                ...base,
                type: 'task.update',
                taskId: 't1',
                references: many(MAX_TASK_REFERENCES + 1),
            }).success
        ).toBe(false);
    });
});

describe('task comments', () => {
    test('task.comment.add takes the task and the Markdown body, and nothing else is needed (the author is the person)', () => {
        expect(
            commandSchema.safeParse({ ...base, type: 'task.comment.add', taskId: 't1', body: '**Found it**' }).success
        ).toBe(true);
        expect(commandSchema.safeParse({ ...base, type: 'task.comment.add', taskId: 't1' }).success).toBe(false);
        expect(commandSchema.safeParse({ ...base, type: 'task.comment.add', body: 'x' }).success).toBe(false);
        expect(commandSchema.safeParse({ ...base, type: 'task.comment.add', taskId: 't1', body: 3 }).success).toBe(
            false
        );
        // An empty body is the daemon's refusal, with its own message: the schema lets it through.
        expect(commandSchema.safeParse({ ...base, type: 'task.comment.add', taskId: 't1', body: '' }).success).toBe(
            true
        );
    });

    test('task.comment.edit and task.comment.delete name the task and the comment', () => {
        expect(
            commandSchema.safeParse({
                ...base,
                type: 'task.comment.edit',
                taskId: 't1',
                commentId: 'c1',
                body: 'Better',
            }).success
        ).toBe(true);
        expect(
            commandSchema.safeParse({ ...base, type: 'task.comment.edit', taskId: 't1', commentId: 'c1' }).success
        ).toBe(false);
        expect(
            commandSchema.safeParse({ ...base, type: 'task.comment.edit', taskId: 't1', body: 'Better' }).success
        ).toBe(false);
        expect(
            commandSchema.safeParse({ ...base, type: 'task.comment.delete', taskId: 't1', commentId: 'c1' }).success
        ).toBe(true);
        expect(commandSchema.safeParse({ ...base, type: 'task.comment.delete', commentId: 'c1' }).success).toBe(false);
        expect(commandSchema.safeParse({ ...base, type: 'task.comment.delete', taskId: 't1' }).success).toBe(false);
    });

    test('task.attachment.add and task.attachment.remove name the task and the file', () => {
        for (const type of ['task.attachment.add', 'task.attachment.remove']) {
            expect(commandSchema.safeParse({ ...base, type, taskId: 't1', attachmentId: 'att_1' }).success).toBe(true);
            expect(commandSchema.safeParse({ ...base, type, taskId: 't1' }).success).toBe(false);
            expect(commandSchema.safeParse({ ...base, type, attachmentId: 'att_1' }).success).toBe(false);
        }
    });

    test('a client cannot name the author: a field that is not part of the command is dropped on parsing', () => {
        const parsed = commandSchema.parse({
            ...base,
            type: 'task.comment.add',
            taskId: 't1',
            body: 'x',
            author: { kind: 'run', runId: 'r1' },
        });

        expect(parsed).not.toHaveProperty('author');
        expect(parsed).toMatchObject({ taskId: 't1', body: 'x' });
    });
});

describe('labels', () => {
    test('task.create and task.update take label ids', () => {
        expect(
            commandSchema.safeParse({
                ...base,
                type: 'task.create',
                projectId: 'p1',
                title: 'T',
                labelIds: ['l1', 'l2'],
            }).success
        ).toBe(true);
        expect(commandSchema.safeParse({ ...base, type: 'task.update', taskId: 't1', labelIds: [] }).success).toBe(
            true
        );
        expect(commandSchema.safeParse({ ...base, type: 'task.update', taskId: 't1', labelIds: 'l1' }).success).toBe(
            false
        );
    });

    test('task.label.create takes a name and an optional #rrggbb color, in any case', () => {
        const make = (fields: object) =>
            commandSchema.safeParse({ ...base, type: 'task.label.create', projectId: 'p1', ...fields }).success;

        expect(make({ name: 'Bug' })).toBe(true);
        expect(make({ name: 'Bug', color: '#A1b2C3' })).toBe(true);
        expect(make({ name: 'Bug', color: 'red' })).toBe(false);
        expect(make({ name: 'Bug', color: '#fff' })).toBe(false);
        expect(make({})).toBe(false);
    });

    test('task.label.update and task.label.delete name the label', () => {
        expect(
            commandSchema.safeParse({ ...base, type: 'task.label.update', labelId: 'l1', color: '#112233' }).success
        ).toBe(true);
        expect(commandSchema.safeParse({ ...base, type: 'task.label.update', color: '#112233' }).success).toBe(false);
        expect(commandSchema.safeParse({ ...base, type: 'task.label.delete', labelId: 'l1' }).success).toBe(true);
        expect(commandSchema.safeParse({ ...base, type: 'task.label.delete' }).success).toBe(false);
    });

    test('Blocked is found by its name in any case, whatever its color or id', () => {
        expect(isBlockedLabel({ name: BLOCKED_LABEL })).toBe(true);
        expect(isBlockedLabel({ name: ' blocked ' })).toBe(true);
        expect(isBlockedLabel({ name: 'Unblocked' })).toBe(false);
        expect(labelKey(' Ошибка ')).toBe('ошибка');
    });
});

describe('task.archive and task.unarchive', () => {
    test('task.archive takes the task, and cancel only when the person wants open work closed with it', () => {
        expect(commandSchema.safeParse({ ...base, type: 'task.archive', taskId: 't1' }).success).toBe(true);
        expect(commandSchema.safeParse({ ...base, type: 'task.archive', taskId: 't1', cancel: true }).success).toBe(
            true
        );
        expect(commandSchema.safeParse({ ...base, type: 'task.archive', taskId: 't1', cancel: false }).success).toBe(
            true
        );
        expect(commandSchema.safeParse({ ...base, type: 'task.archive' }).success).toBe(false);
        expect(commandSchema.safeParse({ ...base, type: 'task.archive', taskId: 't1', cancel: 'yes' }).success).toBe(
            false
        );
        expect(commandSchema.safeParse({ ...base, type: 'task.archive', taskId: ['t1'] }).success).toBe(false);
    });

    test('task.unarchive takes the task and nothing else', () => {
        expect(commandSchema.safeParse({ ...base, type: 'task.unarchive', taskId: 't1' }).success).toBe(true);
        expect(commandSchema.safeParse({ ...base, type: 'task.unarchive' }).success).toBe(false);
        // What it restores is the batch of the task, not something a client picks: a field that is not part of the command is dropped on parsing.
        expect(commandSchema.parse({ ...base, type: 'task.unarchive', taskId: 't1', cancel: true })).not.toHaveProperty(
            'cancel'
        );
    });
});

describe('chat.create with a new worktree', () => {
    const create = (workspace: unknown) => ({ ...base, type: 'chat.create', projectId: 'p1', workspace });

    test('takes the prefix of the branch beside the base', () => {
        expect(commandSchema.parse(create({ mode: 'new', base: 'dev', branchPrefix: 'max' }))).toMatchObject({
            workspace: { mode: 'new', base: 'dev', branchPrefix: 'max' },
        });
        expect(commandSchema.safeParse(create({ mode: 'new' })).success).toBe(true);
    });

    test('leaves the rules of the prefix to the domain, so a refusal can name the rule, and only keeps the text short', () => {
        expect(commandSchema.safeParse(create({ mode: 'new', branchPrefix: 'has a space' })).success).toBe(true);
        expect(commandSchema.safeParse(create({ mode: 'new', branchPrefix: 'x'.repeat(501) })).success).toBe(false);
    });

    test('a worktree that exists has no prefix: it was made already', () => {
        expect(
            commandSchema.safeParse(create({ mode: 'existing', path: '/work/tree', branchPrefix: 'max' })).success
        ).toBe(false);
    });
});

describe('chat.create in the checkout of the folder on a branch', () => {
    const create = (workspace: unknown) => ({ ...base, type: 'chat.create', projectId: 'p1', workspace });

    test('takes the branch the checkout is to be on', () => {
        expect(commandSchema.parse(create({ mode: 'main', branch: 'feature/search' }))).toMatchObject({
            workspace: { mode: 'main', branch: 'feature/search' },
        });
    });

    test('needs a branch, and leaves what is a name to the daemon so a refusal can say which rule', () => {
        expect(commandSchema.safeParse(create({ mode: 'main' })).success).toBe(false);
        expect(commandSchema.safeParse(create({ mode: 'main', branch: 'has a space' })).success).toBe(true);
        expect(commandSchema.safeParse(create({ mode: 'main', branch: 'x'.repeat(1001) })).success).toBe(false);
    });

    test('has nothing of a worktree: a field of the other choices is refused', () => {
        expect(commandSchema.safeParse(create({ mode: 'main', branch: 'dev', base: 'main' })).success).toBe(false);
        expect(commandSchema.safeParse(create({ mode: 'main', branch: 'dev', branchPrefix: 'max' })).success).toBe(
            false
        );
        expect(commandSchema.safeParse(create({ mode: 'new', branch: 'dev' })).success).toBe(false);
        expect(commandSchema.safeParse(create({ mode: 'existing', path: '/work/tree', branch: 'dev' })).success).toBe(
            false
        );
    });

    test('a chat with no choice is still the folder as it is', () => {
        expect(commandSchema.safeParse({ ...base, type: 'chat.create', projectId: 'p1' }).success).toBe(true);
    });
});

describe('workspace.open', () => {
    const open = (fields: Record<string, unknown>) => ({ ...base, type: 'workspace.open', projectId: 'p1', ...fields });

    test('takes the project and the path of a worktree, and a folder of the project when it is not the main one', () => {
        expect(commandSchema.safeParse(open({ path: '/work/shop-tree' })).success).toBe(true);
        expect(commandSchema.safeParse(open({ path: '/work/shop-tree', folderId: 'f2' })).success).toBe(true);
    });

    test('needs the project and a path, and a folder that is named is not empty', () => {
        expect(commandSchema.safeParse({ ...base, type: 'workspace.open', path: '/work/shop-tree' }).success).toBe(
            false
        );
        expect(commandSchema.safeParse(open({})).success).toBe(false);
        expect(commandSchema.safeParse(open({ path: '' })).success).toBe(false);
        expect(commandSchema.safeParse(open({ path: '/work/shop-tree', folderId: '' })).success).toBe(false);
    });

    test('has no say in anything else: a field that is not part of the command is dropped on parsing', () => {
        expect(commandSchema.parse(open({ path: '/work/shop-tree', managed: true }))).not.toHaveProperty('managed');
    });
});

describe('workspace.remove', () => {
    const remove = (fields: Record<string, unknown>) => ({
        ...base,
        type: 'workspace.remove',
        projectId: 'p1',
        folderId: 'f1',
        path: '/work/shop-tree',
        ...fields,
    });

    test("takes the project, the folder and the path of a worktree, and the two choices that are the person's", () => {
        expect(commandSchema.safeParse(remove({})).success).toBe(true);
        expect(commandSchema.parse(remove({ discard: true, deleteBranch: false }))).toMatchObject({
            discard: true,
            deleteBranch: false,
        });
    });

    test('needs all three, unlike workspace.open the folder too, and none of them empty', () => {
        for (const field of ['projectId', 'folderId', 'path']) {
            expect(commandSchema.safeParse(remove({ [field]: undefined })).success).toBe(false);
        }

        expect(commandSchema.safeParse(remove({ folderId: '' })).success).toBe(false);
        expect(commandSchema.safeParse(remove({ path: '' })).success).toBe(false);
    });

    test('takes booleans for the choices and drops what is not part of the command', () => {
        expect(commandSchema.safeParse(remove({ discard: 'yes' })).success).toBe(false);
        expect(commandSchema.safeParse(remove({ deleteBranch: 1 })).success).toBe(false);
        expect(commandSchema.parse(remove({ force: true }))).not.toHaveProperty('force');
    });
});

describe('project.updateFolder', () => {
    const update = (settings: unknown) => ({
        ...base,
        type: 'project.updateFolder',
        projectId: 'p1',
        folderId: 'f1',
        settings,
    });

    test('takes a base branch and a setup, each of which may be cleared with null or left out', () => {
        expect(
            commandSchema.safeParse(
                update({ baseBranch: 'origin/next', setup: { files: ['.env', '.env*'], command: 'bun install' } })
            ).success
        ).toBe(true);
        expect(commandSchema.safeParse(update({ baseBranch: null, setup: null })).success).toBe(true);
        expect(commandSchema.safeParse(update({ setup: { files: [] } })).success).toBe(true);
        expect(commandSchema.safeParse(update({})).success).toBe(true);
    });

    test('needs the project, the folder and the settings', () => {
        expect(
            commandSchema.safeParse({ ...base, type: 'project.updateFolder', folderId: 'f1', settings: {} }).success
        ).toBe(false);
        expect(
            commandSchema.safeParse({ ...base, type: 'project.updateFolder', projectId: 'p1', settings: {} }).success
        ).toBe(false);
        expect(
            commandSchema.safeParse({
                ...base,
                type: 'project.updateFolder',
                projectId: 'p1',
                folderId: '',
                settings: {},
            }).success
        ).toBe(false);
        expect(
            commandSchema.safeParse({ ...base, type: 'project.updateFolder', projectId: 'p1', folderId: 'f1' }).success
        ).toBe(false);
    });

    test('leaves the limits to the daemon, which trims the text first and says which limit a refusal is', () => {
        expect(commandSchema.safeParse(update({ baseBranch: '' })).success).toBe(true);
        expect(commandSchema.safeParse(update({ baseBranch: 'b'.repeat(MAX_BASE_BRANCH_LENGTH + 1) })).success).toBe(
            true
        );
        expect(
            commandSchema.safeParse(
                update({ setup: { files: Array.from({ length: MAX_SETUP_FILES + 1 }, (_, index) => `f${index}`) } })
            ).success
        ).toBe(true);
        expect(commandSchema.safeParse(update({ setup: { files: [''] } })).success).toBe(true);
        expect(
            commandSchema.safeParse(update({ setup: { files: [], command: 'x'.repeat(MAX_SETUP_COMMAND_LENGTH + 1) } }))
                .success
        ).toBe(true);
    });

    test('the files are a list of strings, and a setup has to name them', () => {
        expect(commandSchema.safeParse(update({ setup: { command: 'bun install' } })).success).toBe(false);
        expect(commandSchema.safeParse(update({ setup: { files: '.env' } })).success).toBe(false);
        expect(commandSchema.safeParse(update({ baseBranch: 3 })).success).toBe(false);
    });
});

describe('workspace.remove', () => {
    test('accepts explicit disposition and tidy options without changing the ordinary request', () => {
        const request = { ...base, type: 'workspace.remove', projectId: 'p1', folderId: 'f1', path: '/tree' };
        expect(commandSchema.parse(request)).toEqual(request);
        expect(commandSchema.parse({ ...request, chatDisposition: 'archive' })).toMatchObject({
            chatDisposition: 'archive',
        });
        expect(
            commandSchema.parse({ ...request, chatDisposition: 'delete', expectedChatIds: ['c1', 'c2'] })
        ).toMatchObject({
            chatDisposition: 'delete',
            expectedChatIds: ['c1', 'c2'],
        });
        expect(commandSchema.safeParse({ ...request, expectedChatIds: [42] }).success).toBe(false);
        expect(commandSchema.parse({ ...request, tidy: true })).toMatchObject({ tidy: true });
        expect(
            commandSchema.parse({ ...request, tidy: true, chatDisposition: 'archive', expectedChatIds: ['c1'] })
        ).toMatchObject({
            tidy: true,
            chatDisposition: 'archive',
            expectedChatIds: ['c1'],
        });
        expect(commandSchema.safeParse({ ...request, chatDisposition: 'keep' }).success).toBe(false);
    });
});

describe('delegation thread limits', () => {
    test.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])('rejects an invalid active limit %s', limit => {
        expect(
            commandSchema.safeParse({
                requestId: 'request-limit',
                type: 'settings.setThreadLimit',
                key: 'maxActiveThreads',
                value: limit,
            }).success
        ).toBe(false);
    });
});

describe('workflow concurrency setting', () => {
    test.each([0, -1, 1.5, 65])('rejects an invalid limit %s', value => {
        expect(
            commandSchema.safeParse({ requestId: 'request-limit', type: 'settings.setWorkflowConcurrency', value })
                .success
        ).toBe(false);
    });
    test.each([1, 64])('accepts the boundary %s', value => {
        expect(
            commandSchema.safeParse({ requestId: 'request-limit', type: 'settings.setWorkflowConcurrency', value })
                .success
        ).toBe(true);
    });
});

describe('delegation model pools', () => {
    const choice = { kind: 'model', engine: 'claude', model: 'opus' };
    test.each([
        [
            'default',
            'Threads without a role and roles that inherit Default',
            'Handle general tasks or work that does not fit a specialized role',
        ],
        [
            'research',
            'Investigate questions, explore code and gather information',
            'Investigate questions, explore code, and gather evidence to guide decisions',
        ],
        ['code', 'Implement changes and fix issues', 'Implement features, fix bugs, and update tests'],
        [
            'review',
            'Review changes and check results',
            'Independently review changes, identify defects, and verify results',
        ],
    ])('updates the old %s description without replacing user descriptions', (id, old, description) => {
        const legacy = { id, label: id, description: old };
        const find = (settings: Parameters<typeof delegationProfiles>[0]) =>
            delegationProfiles(settings).find(role => role.id === id)?.description;
        expect(find({})).toBe(description);
        expect(find({ profiles: [legacy] })).toBe(description);
        expect(find({ profiles: [{ ...legacy, description: 'Handle support' }] })).toBe('Handle support');
    });
    test('removes optional built-in roles and restores clean defaults without touching other profiles', () => {
        const settings = delegationSettingsSchema.parse({
            research: [choice],
            profiles: [
                { id: 'research', label: 'Research', description: 'Custom research' },
                { id: 'docs', label: 'Docs', description: 'Write documentation' },
            ],
        });
        expect(delegationProfiles(settings).map(role => role.id)).toEqual([
            'default',
            'research',
            'code',
            'review',
            'advisor',
            'qa',
            'design',
            'docs',
        ]);
        const removed = removeDelegationRole(removeDelegationRole(settings, 'research'), 'advisor');
        expect(delegationSettingsSchema.parse(removed).removedBuiltinRoles).toEqual(['research', 'advisor']);
        expect(delegationProfiles(removed).map(role => role.id)).not.toContain('research');
        expect(delegationProfiles(removed).map(role => role.id)).not.toContain('advisor');
        expect(removed.research).toBeUndefined();
        expect(removed.profiles).toEqual([settings.profiles?.[1]]);
        expect(removeDelegationRole(removed, 'default')).toBe(removed);
        expect(delegationSettingsSchema.safeParse({ removedBuiltinRoles: ['default'] }).success).toBe(false);
        const restored = delegationProfiles({ ...removed, removedBuiltinRoles: [] });
        expect(restored.find(role => role.id === 'research')?.models).toBeUndefined();
        expect(restored.find(role => role.id === 'advisor')?.label).toBe('Advisor');
        expect(restored.find(role => role.id === 'docs')).toEqual(settings.profiles?.[1]);
    });

    test('rejects duplicate choices and allows distinct efforts', () => {
        expect(delegationSettingsSchema.safeParse({ code: [choice, choice] }).success).toBe(false);
        expect(delegationSettingsSchema.safeParse({ code: [choice, { ...choice, effort: 'high' }] }).success).toBe(
            true
        );
    });
    test('preserves legacy pools alongside custom profiles and refuses duplicate role IDs', () => {
        const custom = {
            id: 'docs',
            label: 'Documentation',
            description: 'Write docs',
            instructions: 'Use examples',
            models: [],
        };
        const roleSettings = delegationSettingsSchema.parse({ research: [choice], profiles: [custom] });
        expect(delegationProfiles(roleSettings)).toContainEqual(custom);
        expect(delegationProfiles(roleSettings)).toContainEqual(
            expect.objectContaining({ id: 'research', models: [choice] })
        );
        expect(delegationSettingsSchema.safeParse({ profiles: [custom, custom] }).success).toBe(false);
    });
    test('role denials accept only known Clowdy tools, merge without loss and expand categories', () => {
        const profile = {
            id: 'docs',
            label: 'Docs',
            description: '',
            deny: { categories: ['tasks'], tools: ['chat_tell'] },
        };
        expect(delegationSettingsSchema.safeParse({ profiles: [profile] }).success).toBe(true);
        for (const deny of [{ categories: ['shell'] }, { tools: ['Bash'] }, { tools: ['ask_user'] }, { other: [] }]) {
            expect(delegationSettingsSchema.safeParse({ profiles: [{ ...profile, deny }] }).success).toBe(false);
        }
        expect(mergeToolDeny(undefined, { categories: [], tools: [] })).toBeUndefined();
        expect(
            mergeToolDeny({ categories: ['tasks'] }, { categories: ['tasks'], tools: ['old_tool', 'chat_tell'] })
        ).toEqual({
            categories: ['tasks'],
            tools: ['chat_tell', 'old_tool'],
        });
        const names = deniedToolNames({ categories: ['tasks', 'removed'], tools: ['chat_tell'] });
        expect(names.has('task_get')).toBe(true);
        expect(names.has('task_unarchive')).toBe(true);
        expect(names.has('chat_tell')).toBe(true);
        expect(names.has('chat_read')).toBe(false);
        expect(deniedToolNames(undefined).size).toBe(0);
    });
    test('role denials of Claude Code tools accept only known groups, merge without loss and expand to tool names', () => {
        const profile = { id: 'docs', label: 'Docs', description: '', deny: { claude: ['shell', 'web'] } };
        expect(delegationSettingsSchema.safeParse({ profiles: [profile] }).success).toBe(true);
        for (const claude of [['Bash'], ['tasks'], ['shell', 'shell', 'web', 'edits', 'subagents']]) {
            expect(delegationSettingsSchema.safeParse({ profiles: [{ ...profile, deny: { claude } }] }).success).toBe(
                false
            );
        }
        expect(mergeToolDeny({ claude: ['web'] }, { categories: ['tasks'], claude: ['shell', 'web'] })).toEqual({
            categories: ['tasks'],
            claude: ['shell', 'web'],
        });
        expect(mergeToolDeny({ claude: [] })).toBeUndefined();
        expect(deniedClaudeTools({ claude: ['edits', 'subagents'] })).toEqual([
            'Agent',
            'Edit',
            'ListAgents',
            'MultiEdit',
            'NotebookEdit',
            'Task',
            'Write',
        ]);
        expect(deniedClaudeTools({ categories: ['tasks'] })).toEqual([]);
        expect(() => deniedClaudeTools({ claude: ['teleport'] })).toThrow('Unknown Claude Code tool group');
        // A Clowdy tool denial never names a Claude Code tool.
        expect([...deniedToolNames({ claude: ['shell'] })]).toEqual([]);
    });
    test('role context choices accept only an omitted skill list and server names, and narrow down the tree', () => {
        const profile = {
            id: 'lean',
            label: 'Lean',
            description: '',
            context: { codex: { skillCatalog: false, mcpServers: ['docs', 'web_2'] }, claude: { mcpServers: [] } },
        };
        expect(delegationSettingsSchema.safeParse({ profiles: [profile] }).success).toBe(true);
        for (const context of [
            { codex: { skillCatalog: true } },
            { codex: { mcpServers: ['has.dot'] } },
            { codex: { mcpServers: ['../x'] } },
            { codex: { tools: [] } },
            { Codex: {} },
        ]) {
            expect(delegationSettingsSchema.safeParse({ profiles: [{ ...profile, context }] }).success).toBe(false);
        }
        expect(mergeContext(undefined, {})).toBeUndefined();
        expect(mergeContext({ codex: {} })).toBeUndefined();
        expect(
            mergeContext(
                { codex: { mcpServers: ['a', 'b'] }, claude: { skillCatalog: false } },
                { codex: { skillCatalog: false, mcpServers: ['c', 'b'] }, claude: { skillCatalog: true } },
                { codex: {} }
            )
        ).toEqual({ claude: { skillCatalog: false }, codex: { skillCatalog: false, mcpServers: ['b'] } });
        // A selection that keeps nothing stays a selection: an empty list is not the same as none.
        expect(mergeContext({ claude: { mcpServers: [] } }, undefined)).toEqual({ claude: { mcpServers: [] } });
    });
    test('a role context policy accepts only parts left out, beside legacy choices, and narrows down the tree', () => {
        const profile = { id: 'lean', label: 'Lean', description: '' };
        for (const contextPolicy of [{}, { skillCatalog: false }, { skillCatalog: false, mcpServers: false }]) {
            expect(delegationSettingsSchema.safeParse({ profiles: [{ ...profile, contextPolicy }] }).success).toBe(
                true
            );
        }
        const both = { ...profile, contextPolicy: { mcpServers: false }, context: { codex: { mcpServers: ['docs'] } } };
        expect(delegationSettingsSchema.safeParse({ profiles: [both] }).success).toBe(true);
        for (const contextPolicy of [{ skillCatalog: true }, { mcpServers: [] }, { tools: false }]) {
            expect(delegationSettingsSchema.safeParse({ profiles: [{ ...profile, contextPolicy }] }).success).toBe(
                false
            );
        }
        expect(mergeContextPolicy(undefined, {})).toBeUndefined();
        expect(mergeContextPolicy({ skillCatalog: true, mcpServers: true })).toBeUndefined();
        expect(mergeContextPolicy({ mcpServers: false }, { skillCatalog: false, mcpServers: true })).toEqual({
            skillCatalog: false,
            mcpServers: false,
        });
    });
    test('accepts only boolean parent-provider preferences', () => {
        expect(delegationSettingsSchema.parse({ preferParentProvider: true })).toEqual({ preferParentProvider: true });
        expect(delegationSettingsSchema.parse({ preferParentProvider: false })).toEqual({
            preferParentProvider: false,
        });
        expect(delegationSettingsSchema.safeParse({ preferParentProvider: 'true' }).success).toBe(false);
    });
    test('validates threshold order and bounds', () => {
        for (const settings of [
            { reduceUsageAt: -1 },
            { stopUsageAt: 101 },
            { reduceUsageAt: 100 },
            { stopUsageAt: 79 },
        ])
            expect(delegationSettingsSchema.safeParse(settings).success).toBe(false);
        expect(delegationSettingsSchema.safeParse({ reduceUsageAt: 50, stopUsageAt: 90 }).success).toBe(true);
    });
});

describe('workflow delegation choices', () => {
    test('preserves legacy settings and accepts independent workflow switches', () => {
        expect(delegationSettingsSchema.parse({})).toEqual({});
        expect(delegationSettingsSchema.parse({ clowdyWorkflows: false })).toEqual({ clowdyWorkflows: false });
    });
});

describe('MCP commands', () => {
    const requestId = 'req-12345678';

    test('validates stdio and http/sse server payloads and rejects reserved or malformed inputs', () => {
        expect(
            commandSchema.safeParse({
                requestId,
                type: 'mcp.upsert',
                server: {
                    name: 'filesystem',
                    transport: 'stdio',
                    command: 'npx',
                    args: ['-y', '@modelcontextprotocol/server-filesystem'],
                    env: { ROOT: '/tmp' },
                },
            }).success
        ).toBe(true);

        expect(
            commandSchema.safeParse({
                requestId,
                type: 'mcp.upsert',
                projectId: 'prj_1',
                server: {
                    id: 'srv_1',
                    name: 'linear',
                    transport: 'http',
                    url: 'https://mcp.linear.app/mcp',
                    headers: { Authorization: 'Bearer token' },
                    enabled: false,
                },
            }).success
        ).toBe(true);

        for (const server of [
            { name: 'clowdy', transport: 'stdio', command: 'echo' },
            { name: 'Clowdy', transport: 'stdio', command: 'echo' },
            { name: 'bad name', transport: 'stdio', command: 'echo' },
            { name: 'docs', transport: 'stdio' },
            { name: 'docs', transport: 'http', url: 'ftp://example.com' },
            { name: 'docs', transport: 'http', url: 'not-a-url' },
            { name: 'docs', transport: 'sse', url: 'https://example.com/sse' },
        ]) {
            expect(commandSchema.safeParse({ requestId, type: 'mcp.upsert', server }).success).toBe(false);
        }

        expect(
            commandSchema.safeParse({ requestId, type: 'mcp.setEnabled', id: 'srv_1', enabled: false }).success
        ).toBe(true);
        expect(
            commandSchema.safeParse({ requestId, type: 'mcp.remove', id: 'srv_1', projectId: 'prj_1' }).success
        ).toBe(true);
    });
});

describe('autopilot policies', () => {
    const requestId = 'req-12345678';

    test('validates chat.setAutopilot and chat.create with granular policies', () => {
        const policy = defaultAutopilotPolicy('safe');
        expect(commandSchema.safeParse({ requestId, type: 'chat.setAutopilot', chatId: 'c1', policy }).success).toBe(
            true
        );
        expect(
            parseBackendWorkspaceBody(
                'workspace-command',
                JSON.stringify({ requestId, type: 'chat.setAutopilot', chatId: 'c1', policy })
            )
        ).not.toBeNull();
        expect(
            commandSchema.safeParse({
                requestId,
                type: 'chat.create',
                projectId: 'p1',
                autopilotPolicy: defaultAutopilotPolicy('full'),
            }).success
        ).toBe(true);
        expect(
            commandSchema.safeParse({
                requestId,
                type: 'chat.setAutopilot',
                chatId: 'c1',
                policy: { ...policy, level: 'full' },
            }).success
        ).toBe(true);
        expect(
            commandSchema.safeParse({
                requestId,
                type: 'chat.setAutopilot',
                chatId: 'c1',
                policy: { ...policy, level: 'custom' },
            }).success
        ).toBe(false);
        expect(
            commandSchema.safeParse({
                requestId,
                type: 'settings.setAutopilotProfiles',
                profiles: {
                    off: { ...preferencesFromAutopilotPolicy(defaultAutopilotPolicy('off')), permissions: 'full' },
                    safe: {
                        ...preferencesFromAutopilotPolicy(defaultAutopilotPolicy('safe')),
                        permissions: 'accept-edits',
                    },
                    full: { ...preferencesFromAutopilotPolicy(defaultAutopilotPolicy('full')), permissions: 'full' },
                },
            }).success
        ).toBe(true);
        expect(
            commandSchema.safeParse({
                requestId,
                type: 'project.update',
                projectId: 'p1',
                settings: {
                    autopilotProfiles: {
                        safe: {
                            ...preferencesFromAutopilotPolicy(defaultAutopilotPolicy('safe')),
                            permissions: 'accept-edits',
                        },
                    },
                },
            }).success
        ).toBe(true);
        expect(
            commandSchema.safeParse({
                requestId,
                type: 'project.update',
                projectId: 'p1',
                settings: { autopilotProfiles: null },
            }).success
        ).toBe(true);

        const normalizedSpace = normalizeAutopilotProfiles({
            safe: {
                ...preferencesFromAutopilotPolicy(defaultAutopilotPolicy('safe')),
                delivery: {
                    mode: 'pr',
                    triage: { ...defaultAutopilotPolicy('full').delivery.triage, mergeWhenReady: true },
                },
            },
        });
        expect(normalizedSpace.safe?.delivery.triage.mergeWhenReady).toBe(false);
        const mergedProfiles = resolveSpaceAutopilotProfiles(
            {
                off: { ...preferencesFromAutopilotPolicy(defaultAutopilotPolicy('off')), permissions: 'full' },
                safe: { ...preferencesFromAutopilotPolicy(defaultAutopilotPolicy('safe')), grill: false },
            },
            {
                off: undefined,
                safe: {
                    ...preferencesFromAutopilotPolicy(defaultAutopilotPolicy('safe')),
                    delivery: { ...defaultAutopilotPolicy('safe').delivery, mode: 'keep' },
                },
            }
        );
        expect(mergedProfiles.off?.permissions).toBe('full');
        expect(mergedProfiles.safe?.delivery.mode).toBe('keep');
    });

    test('enforces Off/Safe/Full ceilings while preserving remembered preferences across slider moves', () => {
        const customized = {
            ...defaultAutopilotPolicy('safe'),
            review: { code: true, visual: true },
            delivery: {
                mode: 'merge-checkout' as const,
                triage: { enabled: false, comments: 'bots' as const, autoReply: false, mergeWhenReady: false },
            },
        };
        const off = toggleAutopilotPolicy(customized);
        expect(off).toEqual({ ...defaultAutopilotPolicy('off'), lastActiveLevel: 'safe' });
        expect(toggleAutopilotPolicy(off)).toEqual(defaultAutopilotPolicy('safe'));

        const offPrefs = preferencesFromAutopilotPolicy({
            ...defaultAutopilotPolicy('off'),
            grill: false,
            review: { code: true, visual: false },
            delivery: { ...defaultAutopilotPolicy('off').delivery, mode: 'merge-checkout' },
        });
        const safePrefs = preferencesFromAutopilotPolicy({
            ...defaultAutopilotPolicy('safe'),
            grill: true,
            review: { code: true, visual: true },
            delivery: {
                mode: 'pr',
                triage: {
                    enabled: true,
                    conflicts: true,
                    bots: true,
                    humans: true,
                    comments: 'all',
                    autoReply: true,
                    mergeWhenReady: true,
                },
            },
        });
        const fullPrefs = preferencesFromAutopilotPolicy({
            ...defaultAutopilotPolicy('full'),
            grill: false,
            review: { code: false, visual: true },
            delivery: {
                ...defaultAutopilotPolicy('full').delivery,
                triage: {
                    ...defaultAutopilotPolicy('full').delivery.triage,
                    mergeWhenReady: true,
                },
            },
        });
        const profiles = { off: offPrefs, safe: safePrefs, full: fullPrefs };

        // Each mode remembers its own independent profile across slider moves.
        const switchedOff = applyAutopilotLevel(defaultAutopilotPolicy('full'), 'off', profiles);
        expect(switchedOff).toMatchObject({
            level: 'off',
            lastActiveLevel: 'full',
            grill: false,
            review: { code: true, visual: false },
            delivery: { mode: 'merge-checkout', triage: { enabled: false, autoReply: false, mergeWhenReady: false } },
        });
        const switchedSafe = applyAutopilotLevel(switchedOff, 'safe', profiles);
        expect(switchedSafe).toMatchObject({
            level: 'safe',
            lastActiveLevel: 'safe',
            grill: true,
            review: { code: true, visual: true },
            delivery: { mode: 'pr', triage: { enabled: true, humans: true, autoReply: false, mergeWhenReady: false } },
        });
        const switchedFull = applyAutopilotLevel(switchedSafe, 'full', profiles);
        expect(switchedFull).toMatchObject({
            level: 'full',
            lastActiveLevel: 'full',
            grill: false,
            review: { code: false, visual: true },
            delivery: { mode: 'pr', triage: { enabled: true, humans: true, autoReply: true, mergeWhenReady: true } },
        });
        // Out-of-ceiling delivery choices are still clamped to the target mode's ceiling, while Safe keeps Full access permissions.
        expect(applyAutopilotLevel(defaultAutopilotPolicy('full'), 'off', { off: fullPrefs })).toMatchObject({
            level: 'off',
            permissions: 'full',
            grill: false,
            review: { code: false, visual: true },
            delivery: { mode: 'keep', triage: { enabled: false, autoReply: false, mergeWhenReady: false } },
        });
        expect(applyAutopilotLevel(defaultAutopilotPolicy('off'), 'safe', { safe: fullPrefs })).toMatchObject({
            level: 'safe',
            permissions: 'full',
            delivery: { mode: 'pr', triage: { autoReply: false, mergeWhenReady: false } },
        });

        expect(defaultAutopilotPolicy('off').permissions).toBe('auto');
        expect(defaultAutopilotPolicy('safe').permissions).toBe('full');
        expect(defaultAutopilotPolicy('full').permissions).toBe('full');
        expect(defaultAutopilotPolicy('off').grill).toBe(true);
        expect(defaultAutopilotPolicy('safe').grill).toBe(true);
        expect(defaultAutopilotPolicy('full').grill).toBe(false);
        expect(defaultAutopilotPolicy('off').grillTimeoutMinutes).toBe(0);
        expect(defaultAutopilotPolicy('safe').grillTimeoutMinutes).toBe(10);
        expect(defaultAutopilotPolicy('full').grillTimeoutMinutes).toBe(10);
        expect(defaultAutopilotPolicy('off').continueTasks).toBe(false);
        expect(defaultAutopilotPolicy('safe').continueTasks).toBe(true);
        expect(defaultAutopilotPolicy('full').continueTasks).toBe(true);
        expect(defaultAutopilotPolicy('off').ciWake).toBe('off');
        expect(defaultAutopilotPolicy('safe').ciWake).toBe('all');
        expect(defaultAutopilotPolicy('full').ciWake).toBe('all');
        expect(defaultAutopilotPolicy('off').tests).toBe(true);
        expect(defaultAutopilotPolicy('safe').tests).toBe(true);
        expect(defaultAutopilotPolicy('full').tests).toBe(true);
        const customTimeoutSafe = applyAutopilotLevel(defaultAutopilotPolicy('off'), 'safe', {
            safe: {
                ...preferencesFromAutopilotPolicy(defaultAutopilotPolicy('safe')),
                grillTimeoutMinutes: 12,
                continueTasks: false,
                ciWake: 'failures',
            },
        });
        expect(customTimeoutSafe.grillTimeoutMinutes).toBe(12);
        expect(customTimeoutSafe.continueTasks).toBe(false);
        expect(customTimeoutSafe.ciWake).toBe('failures');
        const customManual = applyAutopilotLevel(defaultAutopilotPolicy('safe'), 'off', {
            off: {
                ...preferencesFromAutopilotPolicy(defaultAutopilotPolicy('off')),
                continueTasks: true,
                ciWake: 'all',
            },
        });
        expect(customManual.continueTasks).toBe(true);
        expect(customManual.ciWake).toBe('all');
        const legacyProfileSafe = applyAutopilotLevel(defaultAutopilotPolicy('off'), 'safe', {
            safe: {
                permissions: 'full',
                grill: true,
                review: { code: true, visual: false },
                delivery: defaultAutopilotPolicy('safe').delivery,
            },
        });
        expect(legacyProfileSafe.grillTimeoutMinutes).toBe(10);
        expect(legacyProfileSafe.continueTasks).toBe(true);
        expect(legacyProfileSafe.ciWake).toBe('all');
        const legacyProfileOff = applyAutopilotLevel(defaultAutopilotPolicy('safe'), 'off', {
            off: {
                permissions: 'auto',
                grill: true,
                review: { code: false, visual: false },
                delivery: defaultAutopilotPolicy('off').delivery,
            },
        });
        expect(legacyProfileOff.continueTasks).toBe(false);
        expect(legacyProfileOff.ciWake).toBe('off');
        const demotedToDefault = resolveAutopilotPolicy(defaultAutopilotPolicy('safe'), 'default');
        expect(demotedToDefault.level).toBe('off');
        expect(demotedToDefault.continueTasks).toBe(false);
        expect(demotedToDefault.ciWake).toBe('off');
        const demotedCustomCi = resolveAutopilotPolicy(
            { ...defaultAutopilotPolicy('safe'), ciWake: 'failures' },
            'default'
        );
        expect(demotedCustomCi.ciWake).toBe('failures');
        expect(
            commandSchema.safeParse({
                requestId,
                type: 'run.cancelQuestionTimeout',
                runId: 'r1',
                questionId: 'q1',
            }).success
        ).toBe(true);
        const noTestsSafe = applyAutopilotLevel(defaultAutopilotPolicy('off'), 'safe', {
            safe: { ...preferencesFromAutopilotPolicy(defaultAutopilotPolicy('safe')), tests: false },
        });
        expect(noTestsSafe.tests).toBe(false);
        expect(defaultAutopilotPolicy('off').delivery).toEqual({
            mode: 'keep',
            triage: {
                enabled: false,
                conflicts: false,
                bots: false,
                humans: false,
                comments: 'bots',
                autoReply: false,
                mergeWhenReady: false,
            },
        });
        expect(defaultAutopilotPolicy('safe').delivery).toEqual({
            mode: 'pr',
            triage: {
                enabled: true,
                conflicts: true,
                bots: true,
                humans: false,
                comments: 'bots',
                autoReply: true,
                mergeWhenReady: false,
            },
        });
        expect(defaultAutopilotPolicy('full').delivery).toEqual({
            mode: 'pr',
            triage: {
                enabled: true,
                conflicts: true,
                bots: true,
                humans: true,
                comments: 'all',
                autoReply: true,
                mergeWhenReady: false,
            },
        });
        expect(
            resolveAutopilotPolicy({ ...defaultAutopilotPolicy('off'), lastActiveLevel: 'full' }, 'autopilot')
        ).toEqual(defaultAutopilotPolicy('full'));
        expect(applyAutopilotPreset(customized, 'off')).toEqual({
            ...defaultAutopilotPolicy('off'),
            lastActiveLevel: 'safe',
        });
        expect(applyAutopilotPreset(off, 'full')).toEqual(defaultAutopilotPolicy('full'));
        const fullOff = toggleAutopilotPolicy(defaultAutopilotPolicy('full'), { full: fullPrefs });
        expect(fullOff.lastActiveLevel).toBe('full');
        expect(toggleAutopilotPolicy(fullOff, { full: fullPrefs })).toMatchObject({
            level: 'full',
            grill: false,
            review: { code: false, visual: true },
            delivery: { mode: 'pr', triage: { autoReply: true, mergeWhenReady: true } },
        });
        expect(chatModeForAutopilotLevel('off')).toBe('default');
        expect(chatModeForAutopilotLevel('safe')).toBe('autopilot');
        expect(chatModeForAutopilotLevel('full')).toBe('autopilot');
        expect(resolveAutopilotPolicy(undefined, 'default').level).toBe('off');
        expect(resolveAutopilotPolicy(undefined, 'autopilot')).toEqual(defaultAutopilotPolicy('safe'));
        // With global profiles provided, stale per-chat fields are ignored while level and lastActiveLevel remain.
        expect(
            resolveAutopilotPolicy(
                { ...defaultAutopilotPolicy('off'), review: { code: true, visual: false }, lastActiveLevel: 'full' },
                'default',
                {}
            )
        ).toEqual({ ...defaultAutopilotPolicy('off'), lastActiveLevel: 'full' });
        expect(
            resolveAutopilotPolicy({ ...defaultAutopilotPolicy('off'), lastActiveLevel: 'full' }, 'autopilot', profiles)
        ).toMatchObject({
            level: 'full',
            grill: false,
            review: { code: false, visual: true },
        });

        // Mode ceiling clamping and upward-only auto-promotion.
        const prSafe = {
            ...defaultAutopilotPolicy('safe'),
            delivery: {
                mode: 'pr' as const,
                triage: {
                    enabled: true,
                    conflicts: true,
                    bots: true,
                    humans: false,
                    autoReply: false,
                    mergeWhenReady: false,
                },
            },
        };
        expect(minimumAutopilotLevelForPolicy(prSafe)).toBe('safe');
        expect(normalizeAutopilotPolicy(prSafe)?.level).toBe('safe');
        expect(clampAutopilotPolicyForLevel({ ...prSafe, level: 'off' }).delivery.mode).toBe('keep');
        expect(
            clampAutopilotPolicyForLevel({
                ...prSafe,
                delivery: {
                    ...prSafe.delivery,
                    triage: { ...prSafe.delivery.triage, autoReply: true, mergeWhenReady: true },
                },
            }).delivery.triage
        ).toMatchObject({ autoReply: true, mergeWhenReady: false });
        expect(
            clampAutopilotPolicyForLevel({
                ...prSafe,
                delivery: {
                    ...prSafe.delivery,
                    triage: { ...prSafe.delivery.triage, humans: true, autoReply: true, mergeWhenReady: true },
                },
            }).delivery.triage
        ).toMatchObject({ humans: true, autoReply: false, mergeWhenReady: false });
        expect(promoteAutopilotPolicyLevel({ ...prSafe, level: 'off' }).level).toBe('safe');
        expect(
            promoteAutopilotPolicyLevel({
                ...prSafe,
                level: 'safe',
                delivery: { ...prSafe.delivery, triage: { ...prSafe.delivery.triage, mergeWhenReady: true } },
            }).level
        ).toBe('full');

        const noCommit = {
            ...defaultAutopilotPolicy('off'),
            delivery: { ...defaultAutopilotPolicy('off').delivery, mode: 'none' as const },
        };
        expect(minimumAutopilotLevelForPolicy(noCommit)).toBe('off');
        expect(clampAutopilotPolicyForLevel(noCommit).delivery.mode).toBe('none');
        expect(clampAutopilotPolicyForLevel({ ...noCommit, level: 'safe' }).delivery.mode).toBe('none');
        expect(clampAutopilotPolicyForLevel({ ...noCommit, level: 'full' }).delivery.mode).toBe('none');

        // Legacy `'custom'` records migrate cleanly to `'safe'` or `'full'`.
        expect(
            normalizeAutopilotPolicy({
                ...prSafe,
                level: 'custom' as unknown as 'safe',
                delivery: { ...prSafe.delivery, triage: { ...prSafe.delivery.triage, humans: true, autoReply: true } },
            })?.level
        ).toBe('full');
        expect(
            normalizeAutopilotPolicy({
                ...prSafe,
                level: 'custom' as unknown as 'safe',
            })?.level
        ).toBe('safe');
        expect(
            resolveAutopilotTriage({ enabled: true, comments: 'bots', autoReply: false, mergeWhenReady: false })
        ).toEqual({
            enabled: true,
            conflicts: true,
            bots: true,
            humans: false,
            comments: 'bots',
            autoReply: false,
            mergeWhenReady: false,
        });
        // An older version may have stored a triage of CI alone, which asks for nothing any more.
        const ciOnly = { enabled: true, ci: true, autoReply: false, mergeWhenReady: false };
        expect(resolveAutopilotTriage(ciOnly)).toMatchObject({ enabled: false, conflicts: false, bots: false });
    });
});

describe("the person's choices as a device takes them", () => {
    const role = (id: string, deny?: object) => ({ id, label: id, description: '', ...(deny && { deny }) }) as never;

    test('a restriction of a role is added and never lifted', () => {
        const own = {
            profiles: [
                role('review', { claude: ['shell'] }),
                role('code', { categories: ['tasks'] }),
                role('gone', { claude: ['web'] }),
            ],
        };
        const shared = { reduceUsageAt: 70, profiles: [role('review', { claude: ['edits'] }), role('new')] };
        const taken = takeDelegation(own, shared);
        expect(taken.reduceUsageAt).toBe(70);
        expect(taken.profiles?.map(({ id, deny }) => [id, deny])).toEqual([
            ['review', { claude: ['edits', 'shell'] }],
            ['new', undefined],
            ['code', { categories: ['tasks'] }],
        ]);
        expect(takeDelegation({}, {})).toEqual({});
    });

    test('permissions are the ones of the device', () => {
        const profile = { grill: true, review: 'off', delivery: { mode: 'keep' } } as never as object;
        const taken = takeAutopilotProfiles(
            { safe: { ...profile, permissions: 'ask' }, off: profile } as never,
            {
                safe: { ...profile, grill: false, permissions: 'full' },
                full: { ...profile, permissions: 'full' },
            } as never
        );
        expect(taken).toEqual({
            safe: { ...profile, grill: false, permissions: 'ask' },
            off: profile,
            full: profile,
        } as never);
    });
});
