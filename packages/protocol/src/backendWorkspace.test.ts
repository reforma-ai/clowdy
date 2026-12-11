import { describe, expect, test } from 'vitest';

import {
    BACKEND_WORKSPACE_BASE_OPERATIONS,
    BACKEND_WORKSPACE_LIVE_OPERATIONS,
    backendWorkspaceBody,
    backendWorkspaceDeadlineMs,
    classifyBackendWorkspaceRoute,
    MAX_BACKEND_WORKSPACE_BATCH,
    negotiateBackendWorkspaceOperations,
    parseBackendWorkspaceBody,
} from './backendWorkspace';

describe('workspace route boundary', () => {
    test('negotiates only the finite chat worktree removal preview with strict stale-place input', () => {
        const target = '/v1/spaces/spc_1/chats/cht_1/worktree/removal-preview';
        const expectedPlace = { projectId: 'prj_1', chatId: 'local_1', folderId: 'fld_1', workspaceId: 'wsp_1' };
        expect(classifyBackendWorkspaceRoute('POST', target, 'http')?.operation).toBe('chat-worktree-removal-preview');
        expect(classifyBackendWorkspaceRoute('GET', target, 'http')).toBeNull();
        expect(classifyBackendWorkspaceRoute('POST', `${target}?path=elsewhere`, 'http')).toBeNull();
        expect(parseBackendWorkspaceBody('chat-worktree-removal-preview', JSON.stringify({ expectedPlace }))).toBe(
            JSON.stringify({ expectedPlace })
        );
        expect(
            parseBackendWorkspaceBody(
                'chat-worktree-removal-preview',
                JSON.stringify({ expectedPlace, path: '/other' })
            )
        ).toBeNull();
        const extended = '/v1/spaces/spc_1/chats/cht_1/worktree/removal-options-preview';
        expect(classifyBackendWorkspaceRoute('POST', extended, 'http')?.operation).toBe(
            'chat-worktree-removal-options-preview'
        );
        expect(classifyBackendWorkspaceRoute('POST', `${extended}?deleteBranch=true`, 'http')).toBeNull();
        expect(
            parseBackendWorkspaceBody('chat-worktree-removal-options-preview', JSON.stringify({ expectedPlace }))
        ).toBe(JSON.stringify({ expectedPlace }));
        expect(
            parseBackendWorkspaceBody(
                'chat-worktree-removal-options-preview',
                JSON.stringify({ expectedPlace, discard: true })
            )
        ).toBeNull();
        expect(negotiateBackendWorkspaceOperations(['chat-worktree-removal-preview'])).not.toContain(
            'chat-worktree-removal-options-preview'
        );
        expect(negotiateBackendWorkspaceOperations(['chat-worktree-removal-options-preview'])).toContain(
            'chat-worktree-removal-options-preview'
        );
        const origin = '/v1/spaces/spc_1/chats/cht_1/worktree/removal-origin-preview';
        expect(classifyBackendWorkspaceRoute('POST', origin, 'http')?.operation).toBe(
            'chat-worktree-removal-origin-preview'
        );
        expect(
            parseBackendWorkspaceBody('chat-worktree-removal-origin-preview', JSON.stringify({ expectedPlace }))
        ).toBe(JSON.stringify({ expectedPlace }));
        expect(
            parseBackendWorkspaceBody(
                'chat-worktree-removal-origin-preview',
                JSON.stringify({ expectedPlace, url: 'https://elsewhere' })
            )
        ).toBeNull();
        expect(negotiateBackendWorkspaceOperations(['chat-worktree-removal-options-preview'])).not.toContain(
            'chat-worktree-removal-origin-preview'
        );
        const personal = '/v1/spaces/spc_1/chats/cht_1/worktree/removal-personal-origin-preview';
        expect(classifyBackendWorkspaceRoute('POST', personal, 'http')?.operation).toBe(
            'chat-worktree-removal-personal-origin-preview'
        );
        expect(
            parseBackendWorkspaceBody(
                'chat-worktree-removal-personal-origin-preview',
                JSON.stringify({ expectedPlace })
            )
        ).toBe(JSON.stringify({ expectedPlace }));
        expect(
            parseBackendWorkspaceBody(
                'chat-worktree-removal-personal-origin-preview',
                JSON.stringify({ expectedPlace, identity: 'personal' })
            )
        ).toBeNull();
        expect(negotiateBackendWorkspaceOperations(['chat-worktree-removal-origin-preview'])).not.toContain(
            'chat-worktree-removal-personal-origin-preview'
        );
        expect(negotiateBackendWorkspaceOperations(BACKEND_WORKSPACE_BASE_OPERATIONS)).not.toContain(
            'chat-worktree-removal-preview'
        );
        expect(negotiateBackendWorkspaceOperations(['chat-worktree-removal-preview'])).toContain(
            'chat-worktree-removal-preview'
        );
        expect(
            classifyBackendWorkspaceRoute('POST', '/v1/spaces/spc_1/chats/cht_1/worktree/removals', 'http')
        ).toBeNull();
    });
    test.each([
        ['/v1/spaces/spc_1/chats/cht_1/binding', 'http', 'chat-binding'],
        ['/v1/health', 'http', 'health'],
        ['/v1/snapshot', 'http', 'snapshot'],
        ['/v1/events?cursor=42&projectId=prj_1', 'sse', 'events'],
        ['/v1/terminals/term_1/stream', 'websocket', 'terminal-stream'],
        ['/v1/projects/prj_1/fs/list?folderId=fld_1&path=src/app&depth=2', 'http', 'fs-list'],
        ['/v1/projects/prj_1/fs/list?folderId=fld_1&workspaceId=wsp_1', 'http', 'fs-list'],
        ['/v1/projects/prj_1/fs/file?folderId=fld_1&path=a%20b%2Fc.txt', 'http', 'fs-read'],
        ['/v1/projects/prj_1/fs/watch?folderId=fld_1&workspaceId=wsp_1', 'sse', 'fs-watch'],
    ])('classifies the supported daemon target %s', (target, transport, operation) => {
        expect(classifyBackendWorkspaceRoute('GET', target, transport)).toEqual({
            operation,
            transport,
            method: 'GET',
            target,
        });
    });

    test('admits a file write only as PUT of one named file', () => {
        const target = '/v1/projects/prj_1/fs/file?folderId=fld_1&path=src/a.ts';
        expect(classifyBackendWorkspaceRoute('PUT', target, 'http')).toEqual({
            operation: 'fs-write',
            transport: 'http',
            method: 'PUT',
            target,
        });
        expect(classifyBackendWorkspaceRoute('PUT', '/v1/projects/prj_1/fs/list?folderId=fld_1', 'http')).toBeNull();
        expect(classifyBackendWorkspaceRoute('PUT', '/v1/projects/prj_1/fs/watch?folderId=fld_1', 'sse')).toBeNull();
        expect(classifyBackendWorkspaceRoute('PUT', '/v1/health', 'http')).toBeNull();
        expect(classifyBackendWorkspaceRoute('DELETE', target, 'http')).toBeNull();
    });

    test.each([
        '/v1/projects/prj_1/fs/file?folderId=fld_1',
        '/v1/projects/prj_1/fs/file?folderId=fld_1&path=',
        '/v1/projects/prj_1/fs/file?path=a.txt',
        '/v1/projects/prj_1/fs/file?folderId=fld_1&path=..%2Fsecret',
        '/v1/projects/prj_1/fs/file?folderId=fld_1&path=a%2F..%2Fb',
        '/v1/projects/prj_1/fs/file?folderId=fld_1&path=%2Fetc%2Fpasswd',
        '/v1/projects/prj_1/fs/file?folderId=fld_1&path=a%5Cb',
        '/v1/projects/prj_1/fs/file?folderId=fld_1&path=a%00b',
        '/v1/projects/prj_1/fs/file?folderId=fld_1&path=a%2F%2Fb',
        '/v1/projects/prj_1/fs/file?folderId=fld_1&path=a.txt&path=b.txt',
        '/v1/projects/prj_1/fs/file?folderId=fld_1&path=a.txt&depth=1',
        '/v1/projects/prj_1/fs/list?folderId=fld_1&depth=1e3',
        '/v1/projects/prj_1/fs/list?folderId=..',
        '/v1/projects/prj_1/fs/list?folderId=fld_1&token=x',
        '/v1/projects/prj_1/fs/watch?folderId=fld_1&path=src',
        '/v1/projects/prj_1/fs/move?folderId=fld_1',
        '/v1/projects/prj_1/fs/search?folderId=fld_1',
        '/v1/projects/prj%201/fs/list?folderId=fld_1',
        '/v1/projects/prj_1/path/resolve?folderId=fld_1&path=~',
    ])('refuses a file target outside the finite policy %s', target => {
        expect(classifyBackendWorkspaceRoute('GET', target, 'http')).toBeNull();
        expect(classifyBackendWorkspaceRoute('GET', target, 'sse')).toBeNull();
    });

    test.each([
        ['/v1/backend-worker', 'http'],
        ['/v1/commands', 'http'],
        ['/v1/interactive', 'websocket'],
        ['/v1/browser/control', 'websocket'],
        ['/v1/unknown', 'http'],
        ['/v1/health', 'websocket'],
        ['/v1/events', 'http'],
        ['/v1/terminals/term_1/stream', 'http'],
        ['/v1/events?token=secret', 'sse'],
        ['/v1/events?constructor=value', 'sse'],
        ['/v1/events?cursor=1&cursor=2', 'sse'],
        ['/v1/events?cursor=9007199254740992', 'sse'],
        ['/v1/events?projectId=', 'sse'],
        ['/v1/health?anything=1', 'http'],
        ['https://machine/v1/health', 'http'],
        ['/v1//health', 'http'],
        ['/v1/../v1/health', 'http'],
        ['/v1/%68ealth', 'http'],
        ['/v1/health#fragment', 'http'],
        ['/v1/health\\ignored', 'http'],
    ])('refuses unsupported identity or route %s', (target, transport) => {
        expect(classifyBackendWorkspaceRoute('GET', target, transport)).toBeNull();
    });

    test('refuses a write even when the path names a supported read', () => {
        expect(classifyBackendWorkspaceRoute('POST', '/v1/snapshot', 'http')).toBeNull();
    });

    test('bounds input before parsing', () => {
        expect(classifyBackendWorkspaceRoute('GET', `/v1/events?projectId=${'a'.repeat(4096)}`, 'sse')).toBeNull();
    });
});

describe('standard project operations', () => {
    test.each([
        ['GET', '/v1/projects/prj_1/fs/find?folderId=fld_1&query=app*.ts', 'fs-find'],
        ['GET', '/v1/projects/prj_1/fs/find?folderId=fld_1&workspaceId=wsp_1', 'fs-find'],
        ['POST', '/v1/projects/prj_1/fs/search', 'fs-search'],
        ['POST', '/v1/projects/prj_1/fs/folder', 'fs-folder'],
        ['POST', '/v1/projects/prj_1/fs/move', 'fs-move'],
        ['POST', '/v1/projects/prj_1/fs/copy', 'fs-copy'],
        ['POST', '/v1/projects/prj_1/fs/delete', 'fs-delete'],
        ['GET', '/v1/projects/prj_1/path/resolve?folderId=fld_1&path=src/a.ts', 'path-resolve'],
        ['GET', '/v1/projects/prj_1/path/resolve?folderId=fld_1&path=', 'path-resolve'],
        ['GET', '/v1/projects/prj_1/snapshot', 'project-snapshot'],
        ['GET', '/v1/projects/prj_1/worktrees', 'project-worktrees'],
        ['GET', '/v1/projects/prj_1/worktrees?fresh=1', 'project-worktrees'],
        ['GET', '/v1/projects/prj_1/docs?workspaceId=wsp_1', 'project-docs'],
        ['GET', '/v1/projects/prj_1/files?query=read&limit=40', 'project-files'],
        ['GET', '/v1/chats/cht_1/items?after=12', 'chat-items'],
        ['GET', '/v1/runs/run_1/items?history=page&before=40', 'run-items'],
        ['GET', '/v1/runs/run_1/items?history=changes&cursor=3:17:x', 'run-items'],
        ['GET', '/v1/runs/run_1/items/itm_1/images/img_1', 'run-item-image'],
        ['GET', '/v1/tasks/tsk_1/detail', 'task-detail'],
        ['GET', '/v1/projects/prj_1/tasks/CLO-759/detail', 'task-detail'],
        ['GET', '/v1/tasks/tsk_1/comments?limit=20&cursor=1700000000000.cmt_01ABC', 'task-comments'],
        ['GET', '/v1/projects/prj_1/archived-tasks?limit=20', 'archived-tasks'],
        ['GET', '/v1/projects/info', 'projects-info'],
        ['GET', '/v1/chats/cht_1/workspace', 'chat-workspace'],
        ['GET', '/v1/agents', 'agent-inventory'],
        ['GET', '/v1/agents/codex/models', 'agent-models'],
        ['GET', '/v1/projects/prj_1/git?folderId=fld_1', 'git-folder'],
        ['GET', '/v1/projects/prj_1/git/head?folderId=fld_1', 'git-head'],
        ['GET', '/v1/projects/prj_1/git/status?folderId=fld_1&workspaceId=wsp_1', 'git-status'],
        ['GET', '/v1/projects/prj_1/git/changes?folderId=fld_1&scope=commit%3Aabc1234', 'git-changes'],
        ['GET', '/v1/projects/prj_1/git/branches?folderId=fld_1', 'git-branches'],
        [
            'GET',
            '/v1/projects/prj_1/git/file?folderId=fld_1&scope=branch&path=new.ts&oldPath=old.ts&from=abc1234',
            'git-file',
        ],
        ['GET', '/v1/projects/prj_1/git/viewed?folderId=fld_1&scope=uncommitted', 'git-viewed'],
    ])('classifies %s %s', (method, target, operation) => {
        expect(classifyBackendWorkspaceRoute(method, target, 'http')).toEqual({
            operation,
            transport: 'http',
            method,
            target,
        });
    });

    test.each([
        ['GET', '/v1/projects/prj_1/fs/search'],
        ['POST', '/v1/projects/prj_1/fs/search?folderId=fld_1'],
        ['PUT', '/v1/projects/prj_1/fs/move'],
        ['POST', '/v1/projects/prj_1/fs/find?folderId=fld_1'],
        ['GET', '/v1/projects/prj_1/fs/find?query=a'],
        ['GET', '/v1/projects/prj_1/path/resolve?folderId=fld_1'],
        ['GET', '/v1/projects/prj_1/path/resolve?folderId=fld_1&path=%2Fetc%2Fpasswd'],
        ['GET', '/v1/projects/prj_1/path/resolve?folderId=fld_1&path=~%2F.ssh'],
        ['GET', '/v1/projects/prj_1/path/resolve?folderId=fld_1&path=C%3A%5CWindows'],
        ['GET', '/v1/projects/prj_1/path/resolve?folderId=fld_1&path=..%2Fx'],
        ['GET', '/v1/projects/prj_1/worktrees?folderId=fld_1&path=tmp%2Ftree'],
        ['GET', '/v1/projects/prj_1/worktrees?path=%2Ftmp%2Ftree'],
        ['GET', '/v1/projects/prj_1/worktrees?folderId=fld_1'],
        ['GET', '/v1/projects/prj_1/worktrees?workspaceId=wsp_1'],
        ['GET', '/v1/projects/prj_1/worktrees?folderId=fld_1&path=%2Ftmp%2F..%2Fetc'],
        ['GET', '/v1/projects/prj_1/worktrees?folderId=fld_1&path=%2Ftmp%0Atree'],
        ['GET', '/v1/projects/prj_1/worktrees?fresh=0'],
        ['GET', '/v1/projects/prj_1/files?limit=1e3'],
        ['GET', '/v1/projects/prj_1/files?query=a%0Ab'],
        ['GET', '/v1/runs/run_1/items?history=all'],
        ['GET', '/v1/tasks/tsk_1/comments?cursor=a%20b'],
        ['GET', '/v1/projects/prj_1/git/status'],
        ['GET', '/v1/projects/prj_1/git/changes?folderId=fld_1&scope=everything'],
        ['GET', '/v1/projects/prj_1/git/file?folderId=fld_1&scope=all'],
        ['GET', '/v1/projects/prj_1/git/file?folderId=fld_1&path=a.ts&from=HEAD~1'],
        ['GET', '/v1/projects/prj_1/git/file?folderId=fld_1&path=..%2Fa.ts'],
        ['GET', '/v1/projects/prj_1/git/pull-request?folderId=fld_1'],
        ['GET', '/v1/projects/prj_1/git/pull-requests?folderId=fld_1&branch=main'],
        ['GET', '/v1/projects/prj_1/git/github-access'],
        ['GET', '/v1/projects/prj_1/git/commit'],
        ['POST', '/v1/projects/prj_1/git/commit?folderId=fld_1'],
        ['DELETE', '/v1/projects/prj_1/git/viewed?folderId=fld_1'],
        ['DELETE', '/v1/projects/prj_1/git/viewed?folderId=fld_1&path=..%2Fa'],
        ['POST', '/v1/projects/prj_1/git/message'],
        ['POST', '/v1/projects/prj_1/git/merge'],
        ['POST', '/v1/projects/prj_1/git/fetch'],
        ['POST', '/v1/projects/prj_1/git/pull'],
        ['POST', '/v1/projects/prj_1/git/push'],
        ['POST', '/v1/projects/prj_1/git/update'],
        ['POST', '/v1/projects/prj_1/git/abort'],
        ['POST', '/v1/projects/prj_1/git/sync'],
        ['POST', '/v1/projects/prj_1/git/publish'],
        ['POST', '/v1/projects/prj_1/git/pull-request/create'],
        ['POST', '/v1/projects/prj_1/git/pull-requests/archive'],
        ['POST', '/v1/git/clone'],
        ['GET', '/v1/git/clone-target?url=x'],
        ['GET', '/v1/git/github/account'],
        ['GET', '/v1/projects/prj_1/attachments/att_1'],
        ['GET', '/v1/servers'],
        ['GET', '/v1/terminals'],
        ['GET', '/v1/machines'],
        ['GET', '/v1/spaces'],
    ])('refuses %s %s', (method, target) => {
        for (const transport of ['http', 'sse', 'websocket'])
            expect(classifyBackendWorkspaceRoute(method, target, transport)).toBeNull();
    });

    test('names how each operation carries its request and how long its answer may take to start', () => {
        expect(backendWorkspaceBody('fs-write')).toBe('bytes');
        expect(backendWorkspaceBody('fs-move')).toBe('json');
        expect(backendWorkspaceBody('fs-search')).toBe('json');
        expect(backendWorkspaceBody('fs-read')).toBe('none');
        expect(backendWorkspaceBody('git-status')).toBe('none');
        expect(backendWorkspaceDeadlineMs('fs-search')).toBeGreaterThan(60_000);
        expect(backendWorkspaceDeadlineMs('fs-read')).toBe(10_000);
    });
});

describe('remote file operation bodies', () => {
    const at = { folderId: 'fld_1' };
    test.each([
        ['fs-folder', { ...at, path: 'src/new' }],
        ['fs-move', { ...at, workspaceId: 'wsp_1', moves: [{ from: 'a.ts', to: 'b/a.ts' }], overwrite: true }],
        ['fs-copy', { ...at, copies: [{ from: 'a', to: 'a copy' }] }],
        ['fs-delete', { ...at, paths: ['old.txt', 'build'] }],
        ['fs-search', { ...at, query: 'needle', matchCase: true, wholeWord: false, exclude: ['dist/**'] }],
    ])('admits a legitimate %s body in canonical form', (operation, body) => {
        const canonical = parseBackendWorkspaceBody(operation as never, `  ${JSON.stringify(body)}\n`);
        expect(canonical).toBe(JSON.stringify(body));
    });

    test.each([
        ['fs-folder', { ...at, path: '' }],
        ['fs-folder', { ...at, path: '../outside' }],
        ['fs-folder', { path: 'a' }],
        ['fs-folder', { ...at, path: 'a', extra: 1 }],
        ['fs-move', { ...at, moves: [{ from: '/etc/passwd', to: 'a' }] }],
        ['fs-move', { ...at, moves: [{ from: 'a', to: 'b', mode: 'x' }] }],
        ['fs-copy', { ...at, copies: [{ from: 'a', to: 'b\\c' }] }],
        ['fs-delete', { ...at, paths: [''] }],
        ['fs-delete', { ...at, paths: ['.git/..'] }],
        ['fs-delete', { ...at, paths: Array.from({ length: MAX_BACKEND_WORKSPACE_BATCH + 1 }, (_, i) => `f${i}`) }],
        ['fs-search', { ...at, query: '' }],
        ['fs-search', { ...at, query: 'x'.repeat(1001) }],
        ['fs-search', { ...at, query: 'a', exclude: ['a\u0000'] }],
        ['fs-search', { folderId: '..', query: 'a' }],
        ['fs-read', { ...at, path: 'a' }],
    ])('refuses %s body %j', (operation, body) => {
        expect(parseBackendWorkspaceBody(operation as never, JSON.stringify(body))).toBeNull();
    });

    test('refuses malformed JSON', () => {
        expect(parseBackendWorkspaceBody('fs-delete', '{"folderId":')).toBeNull();
        expect(parseBackendWorkspaceBody('fs-delete', '[]')).toBeNull();
    });
});

describe('capability negotiation', () => {
    test('a peer that names no operations speaks the base set', () => {
        expect(negotiateBackendWorkspaceOperations(undefined)).toEqual([...BACKEND_WORKSPACE_BASE_OPERATIONS]);
        expect(negotiateBackendWorkspaceOperations('all')).toEqual([...BACKEND_WORKSPACE_BASE_OPERATIONS]);
    });

    test('the shared set is the overlap in canonical order and ignores unknown names', () => {
        expect(negotiateBackendWorkspaceOperations([...BACKEND_WORKSPACE_LIVE_OPERATIONS].reverse())).toEqual([
            ...BACKEND_WORKSPACE_LIVE_OPERATIONS,
        ]);
        expect(negotiateBackendWorkspaceOperations(['fs-move', 'health', 'terminal-stream', 'future-op'])).toEqual([
            'health',
            'fs-move',
            'terminal-stream',
        ]);
    });

    test('the base set stays the first operations of the live set, unchanged', () => {
        expect(BACKEND_WORKSPACE_LIVE_OPERATIONS.slice(0, BACKEND_WORKSPACE_BASE_OPERATIONS.length)).toEqual([
            'health',
            'snapshot',
            'events',
            'fs-list',
            'fs-read',
            'fs-write',
            'fs-watch',
        ]);
    });
});

test('terminal management admits only native project selection and validated terminal creation', () => {
    expect(classifyBackendWorkspaceRoute('GET', '/v1/terminals?projectId=p', 'http')?.operation).toBe('terminal-list');
    expect(classifyBackendWorkspaceRoute('DELETE', '/v1/terminals/t', 'http')?.operation).toBe('terminal-close');
    expect(classifyBackendWorkspaceRoute('GET', '/v1/terminals', 'http')).toBeNull();
    expect(classifyBackendWorkspaceRoute('DELETE', '/v1/terminals/t?force=1', 'http')).toBeNull();
    const body = { projectId: 'p', folderId: 'f', cols: 80, rows: 24 };
    expect(JSON.parse(parseBackendWorkspaceBody('terminal-create', JSON.stringify(body))!)).toEqual(body);
    for (const extra of [{ command: 'sh' }, { path: '/tmp' }, { rows: 0 }, { cols: 80.5 }])
        expect(parseBackendWorkspaceBody('terminal-create', JSON.stringify({ ...body, ...extra }))).toBeNull();
    expect(negotiateBackendWorkspaceOperations(undefined)).not.toContain('terminal-create');
    expect(negotiateBackendWorkspaceOperations(['terminal-list', 'terminal-close'])).toEqual([
        'terminal-list',
        'terminal-close',
    ]);
});

describe('ordinary workspace command admission', () => {
    test('preserves request identity and native project validation shape', () => {
        const raw = '{"type":"project.add","requestId":"ordinary-123","name":"Example"}';
        expect(classifyBackendWorkspaceRoute('POST', '/v1/commands', 'http')?.operation).toBe('workspace-command');
        expect(JSON.parse(parseBackendWorkspaceBody('workspace-command', raw)!)).toEqual(JSON.parse(raw));
    });
    test.each([
        { type: 'agent.add', id: 'other', name: 'Other', command: 'sh', args: [] },
        { type: 'run.decide', runId: 'run_1', approvalId: 'approval_1', decision: 'allow_once' },
        { type: 'project.add', backend: { backendId: 'b', spaceId: 's' }, name: 'Linked' },
        { type: 'chat.send', chatId: 'chat_1', text: 'hello', attachmentIds: ['a'] },
        { type: 'chat.create', projectId: 'prj_1', annotationDraft: { draftId: 'd', screenshotIds: [] } },
        { type: 'task.update', taskId: 'task_1', assigneeUserId: 'another' },
        { type: 'chat.delete', chatId: 'chat_1', removeWorkspace: true },
        { type: 'settings.setBranchPrefix', prefix: 'other' },
    ])('refuses out of scope $type', command => {
        expect(
            parseBackendWorkspaceBody('workspace-command', JSON.stringify({ ...command, requestId: 'ordinary-123' }))
        ).toBeNull();
    });
    test('does not allow model probing or extra query keys on commands', () => {
        expect(classifyBackendWorkspaceRoute('GET', '/v1/agents/codex/models?probe=1', 'http')).toBeNull();
        expect(classifyBackendWorkspaceRoute('POST', '/v1/commands?target=elsewhere', 'http')).toBeNull();
    });
});

describe('local repository writes', () => {
    const place = { folderId: 'fld_1', workspaceId: 'wsp_1' };
    const sha = 'a'.repeat(40);
    test.each([
        ['POST', '/v1/projects/prj_1/git/viewed', 'git-viewed-set'],
        [
            'DELETE',
            '/v1/projects/prj_1/git/viewed?folderId=fld_1&scope=uncommitted&path=src%2Fa.ts',
            'git-viewed-clear',
        ],
        ['POST', '/v1/projects/prj_1/git/commit', 'git-commit'],
        ['POST', '/v1/projects/prj_1/git/discard', 'git-discard'],
        ['POST', '/v1/projects/prj_1/git/init', 'git-init'],
        ['POST', '/v1/projects/prj_1/git/switch', 'git-switch'],
        ['POST', '/v1/projects/prj_1/git/branch-create', 'git-branch-create'],
        ['POST', '/v1/projects/prj_1/git/branch-delete', 'git-branch-delete'],
        ['POST', '/v1/projects/prj_1/git/stash', 'git-stash'],
        [
            'GET',
            '/v1/projects/prj_1/worktrees?fresh=1&folderId=fld_1&path=%2Ftmp%2Ftree&workspaceId=wsp_1',
            'project-worktrees',
        ],
        ['GET', '/v1/projects/prj_1/worktrees?folderId=fld_1&path=C%3A%2Fwork%2Ftree', 'project-worktrees'],
    ])('classifies %s %s', (method, target, operation) => {
        expect(classifyBackendWorkspaceRoute(method, target, 'http')?.operation).toBe(operation);
        expect(BACKEND_WORKSPACE_LIVE_OPERATIONS).toContain(operation);
    });

    test.each([
        ['git-viewed-set', { ...place, scope: 'uncommitted', path: 'a.ts', revision: 'blob:1' }],
        ['git-commit', { ...place, paths: ['a.ts', 'src/b.ts'], message: 'feat: add a\n\nbody' }],
        ['git-commit', { folderId: 'fld_1', paths: [], message: '', conclude: true }],
        ['git-discard', { ...place, paths: ['a.ts'] }],
        ['git-init', { folderId: 'fld_1' }],
        ['git-switch', { ...place, branch: 'feature/x', dirtyPolicy: 'carry' }],
        ['git-switch', { ...place, branch: 'feature/y', create: { start: 'default' } }],
        ['git-branch-create', { ...place, branch: 'feature/z', create: { start: 'current' } }],
        ['git-branch-delete', { ...place, action: 'preview', branch: 'old' }],
        ['git-branch-delete', { ...place, action: 'delete', branch: 'old', localCommit: sha, localUnmerged: true }],
        ['git-stash', { ...place, action: 'list' }],
        ['git-stash', { ...place, action: 'restore', branch: 'main', oid: sha }],
        ['git-stash', { ...place, action: 'file', branch: 'main', oid: sha, path: 'a.ts' }],
    ] as const)('admits the native %s body', (operation, body) => {
        expect(JSON.parse(parseBackendWorkspaceBody(operation, JSON.stringify(body))!)).toEqual(body);
        expect(backendWorkspaceBody(operation)).toBe('json');
    });

    test.each([
        ['git-viewed-set', { ...place, scope: 'everything', path: 'a.ts', revision: 'r' }],
        ['git-commit', { ...place, paths: ['../a.ts'], message: 'x' }],
        ['git-commit', { ...place, paths: ['/etc/passwd'], message: 'x' }],
        ['git-commit', { ...place, paths: ['a.ts'], message: 'x', amend: true }],
        ['git-commit', { ...place, paths: ['a.ts'], message: 'x'.repeat(10_001) }],
        ['git-discard', { ...place, paths: Array.from({ length: 51 }, (_, i) => `f${i}`) }],
        ['git-init', { folderId: 'fld_1', path: '/tmp' }],
        ['git-switch', { ...place, branch: '' }],
        ['git-switch', { ...place, branch: 'a\nb' }],
        ['git-switch', { ...place, branch: 'x', dirtyPolicy: 'discard' }],
        ['git-branch-create', { ...place, branch: 'x' }],
        ['git-branch-create', { ...place, branch: 'x', create: { start: 'origin/main' } }],
        // Deleting on origin pushes with the person's credentials, and a preview of an origin-only branch leads there.
        ['git-branch-delete', { ...place, action: 'preview', branch: 'old', remote: true }],
        ['git-branch-delete', { ...place, action: 'delete', branch: 'old', originCommit: sha }],
        ['git-branch-delete', { ...place, action: 'delete', branch: 'old', localCommit: sha, originCommit: sha }],
        ['git-branch-delete', { ...place, action: 'delete', branch: 'old', localCommit: sha, originUnmerged: true }],
        ['git-branch-delete', { ...place, action: 'delete', branch: 'old' }],
        ['git-stash', { ...place, action: 'push' }],
        ['git-stash', { ...place, action: 'restore', branch: 'main', oid: 'HEAD' }],
        ['git-stash', { ...place, action: 'list', command: 'gc' }],
        ['git-commit', { folderId: '../x', paths: ['a'], message: 'x' }],
    ] as const)('refuses the %s body %j', (operation, body) => {
        expect(parseBackendWorkspaceBody(operation, JSON.stringify(body))).toBeNull();
    });

    test('waits for local writes past the native timeout of a commit or a switch', () => {
        for (const op of ['git-commit', 'git-switch', 'git-stash', 'git-discard'] as const)
            expect(backendWorkspaceDeadlineMs(op)).toBeGreaterThan(120_000);
        expect(backendWorkspaceDeadlineMs('git-viewed-set')).toBe(75_000);
    });

    test('waits for a command longer than the 5 minute native worktree removal', () => {
        expect(backendWorkspaceDeadlineMs('workspace-command')).toBeGreaterThan(5 * 60_000);
    });

    test('admits worktree removal only with the exact confirmed chats when it disposes of chats', () => {
        const remove = {
            type: 'workspace.remove',
            requestId: 'remove-1',
            projectId: 'prj_1',
            folderId: 'fld_1',
            path: '/tmp/tree',
            deleteBranch: true,
            expectedBranch: { name: 'clowdy/x', commit: sha },
        };
        expect(parseBackendWorkspaceBody('workspace-command', JSON.stringify(remove))).not.toBeNull();
        expect(
            parseBackendWorkspaceBody(
                'workspace-command',
                JSON.stringify({
                    ...remove,
                    expectedOrigin: { branch: 'clowdy/x', commit: sha, url: 'https://github.com/acme/repo.git' },
                    expectedContentPin: 'a'.repeat(64),
                })
            )
        ).toBeNull();
        expect(
            parseBackendWorkspaceBody('workspace-command', JSON.stringify({ ...remove, chatDisposition: 'archive' }))
        ).toBeNull();
        expect(
            parseBackendWorkspaceBody(
                'workspace-command',
                JSON.stringify({ ...remove, chatDisposition: 'delete', expectedChatIds: ['cht_1'] })
            )
        ).not.toBeNull();
    });
});

test('binding rejects local claims and streams and stays outside legacy negotiation', () => {
    const target = '/v1/spaces/spc_1/chats/cht_1/binding';
    for (const suffix of ['?folderId=x', '?projectId=x', '?backendId=x', '?workspaceId=x', '?chatId=x'])
        expect(classifyBackendWorkspaceRoute('GET', target + suffix, 'http')).toBeNull();
    expect(classifyBackendWorkspaceRoute('POST', target, 'http')).toBeNull();
    expect(classifyBackendWorkspaceRoute('GET', target, 'sse')).toBeNull();
    expect(negotiateBackendWorkspaceOperations(undefined)).not.toContain('chat-binding');
});

test('chat Git read shapes reject local claims, writes and legacy negotiation', () => {
    for (const op of ['head', 'status', 'changes', 'branches', 'viewed', 'file']) {
        const target = `/v1/spaces/s/chats/c/git/${op}` + (op === 'file' ? '?path=a.txt' : '');
        expect(classifyBackendWorkspaceRoute('GET', target, 'http')?.operation).toBe(`chat-git-${op}`);
        if (op !== 'viewed') expect(classifyBackendWorkspaceRoute('POST', target, 'http')).toBeNull();
        expect(
            classifyBackendWorkspaceRoute('GET', target + (op === 'file' ? '&' : '?') + 'workspaceId=claimed', 'http')
        ).toBeNull();
        expect(negotiateBackendWorkspaceOperations(undefined)).not.toContain(`chat-git-${op}`);
    }
});

test('routed viewed mutations require strict exact-place preconditions and explicit negotiation', () => {
    const value = {
        expectedPlace: { projectId: 'p', chatId: 'c', folderId: 'f', workspaceId: 'w' },
        scope: 'uncommitted',
        path: 'a.txt',
        revision: 'abc',
    };
    expect(parseBackendWorkspaceBody('chat-git-viewed-set', JSON.stringify(value))).not.toBeNull();
    for (const extra of [
        { projectId: 'caller' },
        { remote: 'origin' },
        { expectedPlace: undefined },
        { path: '../a' },
        { revision: 'BAD!' },
    ])
        expect(parseBackendWorkspaceBody('chat-git-viewed-set', JSON.stringify({ ...value, ...extra }))).toBeNull();
    const { revision: _, ...clear } = value;
    expect(parseBackendWorkspaceBody('chat-git-viewed-clear', JSON.stringify(clear))).not.toBeNull();
    expect(parseBackendWorkspaceBody('chat-git-viewed-clear', JSON.stringify(value))).toBeNull();
    expect(negotiateBackendWorkspaceOperations(undefined)).not.toContain('chat-git-viewed-set');
    expect(negotiateBackendWorkspaceOperations(undefined)).not.toContain('chat-git-viewed-clear');
});

test('routed selected writes exclude conclude, native targets and remote operations', () => {
    const expectedPlace = { projectId: 'p', chatId: 'c', folderId: 'f', workspaceId: 'w' };
    for (const operation of ['chat-git-commit', 'chat-git-discard'] as const) {
        const body = {
            expectedPlace,
            paths: ['a.txt'],
            ...(operation === 'chat-git-commit' && { message: 'Selected' }),
        };
        expect(parseBackendWorkspaceBody(operation, JSON.stringify(body))).not.toBeNull();
        for (const extra of [
            { conclude: true },
            { projectId: 'caller' },
            { remote: 'origin' },
            { paths: ['../x'] },
            { paths: [] },
        ])
            expect(parseBackendWorkspaceBody(operation, JSON.stringify({ ...body, ...extra }))).toBeNull();
        expect(negotiateBackendWorkspaceOperations(undefined)).not.toContain(operation);
        expect(backendWorkspaceDeadlineMs(operation)).toBe(130_000);
    }
});

test('managed chat servers accept configured names only and exclude legacy workers', () => {
    expect(classifyBackendWorkspaceRoute('GET', '/v1/spaces/s/chats/c/servers', 'http')?.operation).toBe(
        'chat-server-list'
    );
    const body = { expectedPlace: { projectId: 'p', chatId: 'c', folderId: 'f', workspaceId: null }, name: 'web' };
    for (const op of ['chat-server-start', 'chat-server-stop'] as const) {
        expect(parseBackendWorkspaceBody(op, JSON.stringify(body))).not.toBeNull();
        for (const extra of [
            { command: 'sh' },
            { port: 3000 },
            { url: 'http://localhost' },
            { host: 'localhost' },
            { projectId: 'caller' },
        ])
            expect(parseBackendWorkspaceBody(op, JSON.stringify({ ...body, ...extra }))).toBeNull();
        expect(negotiateBackendWorkspaceOperations(undefined)).not.toContain(op);
    }
    expect(negotiateBackendWorkspaceOperations(undefined)).not.toContain('chat-server-list');
});
