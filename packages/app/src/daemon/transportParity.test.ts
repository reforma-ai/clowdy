import {
    BACKEND_WORKSPACE_COMMAND_POLICY,
    BACKEND_WORKSPACE_LIVE_OPERATIONS,
    type BackendWorkspaceTransport,
    type CommandType,
    classifyBackendWorkspaceRoute,
    commandSchema,
    DEFAULT_AGENT_ISOLATION_POLICY,
    getBackendWorkspaceOperation,
    validateBackendWorkspaceJsonBody,
} from '@clowdy/protocol';
import { describe, expect, it } from 'vitest';

import { ASYNC_TRANSPORT_METHODS } from './httpTransport';
import { TestHttpTransport } from './testing';

import type { CommandInput } from './transport';

const SHA = 'a'.repeat(40);
const DRAFT_UUID = 'a8db1f5c-94a2-49c7-a2c0-b2b6d29cc9a5';
const NEW_CHAT_DRAFT = `@new-chat:prj_1:${DRAFT_UUID}`;
const EMPTY_DOC = {
    type: 'doc' as const,
    content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Hi' }] }],
};
const PLACE = { folderId: 'fld_1', workspaceId: 'wsp_1' } as const;
const STASH = { branch: 'main', oid: SHA, createdAt: 1, title: 'WIP', fileCount: 1 };

interface RecordedRequest {
    method: string;
    target: string;
    transport: BackendWorkspaceTransport;
    body?: string;
}

function createRecorder(isLocal = false) {
    const recorded: RecordedRequest[] = [];
    const fetchImpl = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
        const url = new URL(String(input));
        const method = init.method ?? 'GET';
        const headers = new Headers(init.headers);
        const accept = headers.get('accept');
        const body = typeof init.body === 'string' ? init.body : undefined;
        const target = `${url.pathname}${url.search}`;
        const sse =
            accept === 'text/event-stream' ||
            (method === 'POST' && (url.pathname === '/v1/git/clone' || url.pathname.endsWith('/git/sync')));
        recorded.push({
            method,
            target,
            transport: sse ? 'sse' : 'http',
            ...(body !== undefined && { body }),
        });

        if (sse) {
            const payload =
                url.pathname === '/v1/git/clone'
                    ? 'event: result\ndata: {"type":"result","path":"/tmp/repo"}\n\n'
                    : 'event: result\ndata: {"type":"result","result":{"state":"up-to-date","branch":"main"}}\n\n';
            return new Response(payload, { headers: { 'content-type': 'text/event-stream' } });
        }
        if (url.pathname === '/v1/commands') {
            const parsed = body ? (JSON.parse(body) as { requestId?: string }) : {};
            return Response.json({ ok: true, requestId: parsed.requestId ?? 'req-parity-1', data: {} });
        }
        if (url.pathname === '/v1/browser-settings') {
            return Response.json({ siteAccess: 'ask', enabled: true, revision: DRAFT_UUID });
        }
        if (url.pathname.endsWith('/browser-preview')) {
            return Response.json({});
        }
        if (url.pathname.endsWith('/browser-tabs'))
            return Response.json(method === 'GET' ? { state: 'open', tabs: [] } : { closed: true });
        if (url.pathname.endsWith('/browser-target')) {
            const parsed = body ? (JSON.parse(body) as { action?: string }) : {};
            if (parsed.action === 'select') return Response.json({ generation: 'gen_1' });
            return Response.json({
                target: { sessionId: DRAFT_UUID, tabId: 'tab_1', url: 'http://localhost:3000/' },
            });
        }
        if (/\/git\/stash-save(?:-selected)?$/.test(url.pathname)) return Response.json(STASH);
        if (url.pathname.endsWith('/git/stash')) {
            const parsed = body ? (JSON.parse(body) as { action?: string }) : {};
            if (parsed.action === 'list') return Response.json({ stashes: [] });
            if (parsed.action === 'files') return Response.json({ diff: { files: [] } });
            if (parsed.action === 'file') return Response.json({ sides: { state: 'text', before: '', after: '' } });
            return Response.json({ ok: true });
        }
        if (url.pathname.endsWith('/fs/file') && method === 'GET') {
            return new Response('hello', { headers: { 'x-clowdy-version': '1:1' } });
        }
        if (url.pathname.endsWith('/fs/file') && method === 'PUT') {
            return Response.json({ version: '2:2' });
        }
        if (url.pathname.includes('/annotation-capture-pins/') && method === 'GET') {
            return Response.json({ status: 'active' });
        }
        return Response.json({});
    }) as typeof fetch;

    const transport = new TestHttpTransport({
        url: 'http://127.0.0.1:4310',
        token: 'parity-token',
        isLocal,
        workspaceOperations: [
            'hosted-browser-stream',
            'hosted-browser-target',
            'device-browser-tabs',
            'device-browser-tab',
        ],
        fetch: fetchImpl,
        sleep: async () => undefined,
    });
    return { transport, recorded };
}

/** Valid sample payload for every `CommandType` in `commandSchema`. */
const SAMPLE_COMMANDS: { [K in CommandType]: Extract<CommandInput, { type: K }> } = {
    'project.add': { type: 'project.add', name: 'Space', folders: [] },
    'project.update': { type: 'project.update', projectId: 'prj_1', name: 'Renamed' },
    'project.updateFolder': {
        type: 'project.updateFolder',
        projectId: 'prj_1',
        folderId: 'fld_1',
        settings: { baseBranch: 'main' },
    },
    'project.delete': { type: 'project.delete', projectId: 'prj_1' },
    'project.reorder': { type: 'project.reorder', projectIds: ['prj_1'] },
    'workspace.setComparisonBase': {
        type: 'workspace.setComparisonBase',
        projectId: 'prj_1',
        workspaceId: 'wsp_1',
        baseBranch: 'main',
    },
    'workspace.open': { type: 'workspace.open', projectId: 'prj_1', path: '/tmp/wt' },
    'workspace.create': { type: 'workspace.create', projectId: 'prj_1', folderId: 'fld_1', branchName: 'feat' },
    'workspace.remove': { type: 'workspace.remove', projectId: 'prj_1', folderId: 'fld_1', path: '/tmp/wt' },
    'chat.create': { type: 'chat.create', projectId: 'prj_1', title: 'Chat' },
    'chat.promote': { type: 'chat.promote', chatId: 'cht_1' },
    'chat.move': { type: 'chat.move', chatId: 'cht_1', folderId: 'fld_1', expected: { folderId: 'fld_1' } },
    'chat.moveToNewWorktree': {
        type: 'chat.moveToNewWorktree',
        chatId: 'cht_1',
        branchName: 'feat',
        expected: { folderId: 'fld_1' },
    },
    'chat.rename': { type: 'chat.rename', chatId: 'cht_1', title: 'Renamed' },
    'chat.setMode': { type: 'chat.setMode', chatId: 'cht_1', mode: 'default' },
    'chat.setAutopilot': {
        type: 'chat.setAutopilot',
        chatId: 'cht_1',
        policy: {
            level: 'off',
            review: { code: false, visual: false },
            delivery: { mode: 'none', triage: { enabled: false, autoReply: false, mergeWhenReady: false } },
        },
    },
    'chat.setModel': { type: 'chat.setModel', chatId: 'cht_1', model: 'sonnet' },
    'chat.compact': { type: 'chat.compact', chatId: 'cht_1' },
    'chat.dismissCi': { type: 'chat.dismissCi', chatId: 'cht_1', ciRunId: 'cci_1', token: '1'.repeat(64) },
    'chat.retrySetup': { type: 'chat.retrySetup', chatId: 'cht_1', skipFailed: true },
    'chat.setArchived': {
        type: 'chat.setArchived',
        chatId: 'cht_1',
        archived: true,
        removeWorkspace: true,
        workspaceRemoval: { deleteBranch: true, deleteOrigin: true },
    },
    'chat.delete': {
        type: 'chat.delete',
        chatId: 'cht_1',
        removeWorkspace: true,
        workspaceRemoval: { discard: true, deleteBranch: true, deleteOrigin: true },
    },
    'chat.send': { type: 'chat.send', chatId: 'cht_1', text: 'Hello' },
    'chat.removeQueued': { type: 'chat.removeQueued', chatId: 'cht_1', itemId: 'itm_1' },
    'chat.moveQueued': { type: 'chat.moveQueued', chatId: 'cht_1', itemId: 'itm_1', index: 0 },
    'chat.sendQueued': { type: 'chat.sendQueued', chatId: 'cht_1', itemId: 'itm_1' },
    'chat.fork': { type: 'chat.fork', chatId: 'cht_1', itemId: 'itm_1' },
    'chat.edit': { type: 'chat.edit', chatId: 'cht_1', itemId: 'itm_1', text: 'Edited' },
    'task.location.add': { type: 'task.location.add', taskId: 'tsk_1', chatId: 'cht_1', path: '/tmp/wt' },
    'task.location.update': { type: 'task.location.update', taskId: 'tsk_1', locationId: 'loc_1', path: '/tmp/wt2' },
    'task.location.remove': { type: 'task.location.remove', taskId: 'tsk_1', locationId: 'loc_1' },
    'task.create': { type: 'task.create', projectId: 'prj_1', title: 'Task' },
    'task.update': { type: 'task.update', taskId: 'tsk_1', title: 'Updated' },
    'task.delete': { type: 'task.delete', taskId: 'tsk_1' },
    'task.archive': { type: 'task.archive', taskId: 'tsk_1' },
    'task.unarchive': { type: 'task.unarchive', taskId: 'tsk_1' },
    'task.start': { type: 'task.start', taskId: 'tsk_1' },
    'task.comment.add': { type: 'task.comment.add', taskId: 'tsk_1', body: 'Note' },
    'task.comment.edit': { type: 'task.comment.edit', taskId: 'tsk_1', commentId: 'cmt_1', body: 'Edited' },
    'task.comment.delete': { type: 'task.comment.delete', taskId: 'tsk_1', commentId: 'cmt_1' },
    'task.attachment.add': { type: 'task.attachment.add', taskId: 'tsk_1', attachmentId: 'att_1' },
    'task.attachment.remove': { type: 'task.attachment.remove', taskId: 'tsk_1', attachmentId: 'att_1' },
    'task.label.create': { type: 'task.label.create', projectId: 'prj_1', name: 'Bug' },
    'task.label.update': { type: 'task.label.update', labelId: 'lbl_1', name: 'Feature' },
    'task.label.delete': { type: 'task.label.delete', labelId: 'lbl_1' },
    'run.cancel': { type: 'run.cancel', runId: 'run_1' },
    'run.cancelQuestion': { type: 'run.cancelQuestion', runId: 'run_1', questionId: 'q_1' },
    'run.cancelQuestionTimeout': { type: 'run.cancelQuestionTimeout', runId: 'run_1', questionId: 'q_1' },
    'run.setArchived': { type: 'run.setArchived', runId: 'run_1', archived: true },
    'run.stopAgents': { type: 'run.stopAgents', runId: 'run_1' },
    'run.stopBackground': { type: 'run.stopBackground', runId: 'run_1', itemId: 'itm_1' },
    'run.answer': { type: 'run.answer', runId: 'run_1', questionId: 'q_1', answer: 'Yes' },
    'run.answerWithNote': {
        type: 'run.answerWithNote',
        runId: 'run_1',
        questionId: 'q_1',
        answer: 'Yes',
        note: { text: 'Ship it' },
    },
    'run.decide': { type: 'run.decide', runId: 'run_1', approvalId: 'apr_1', decision: 'allow_once' },
    'agent.add': { type: 'agent.add', id: 'custom', name: 'Custom', command: 'node', args: [] },
    'agent.update': { type: 'agent.update', id: 'claude', enabled: true },
    'agent.signIn': { type: 'agent.signIn', id: 'claude' },
    'agent.maintain': { type: 'agent.maintain', id: 'claude', action: 'update' },
    'agents.installNode': { type: 'agents.installNode' },
    'agent.cancelSignIn': { type: 'agent.cancelSignIn', id: 'claude' },
    'agent.submitSignInCode': { type: 'agent.submitSignInCode', id: 'claude', code: '123456' },
    'agent.remove': { type: 'agent.remove', id: 'custom' },
    'agents.refresh': { type: 'agents.refresh' },
    'agents.setSharedSetting': { type: 'agents.setSharedSetting', id: 'subagents', enabled: true },
    'agents.setCommitMessageProvider': { type: 'agents.setCommitMessageProvider', provider: 'claude' },
    'agents.setChatTitleProvider': { type: 'agents.setChatTitleProvider', provider: 'claude' },
    'agents.setImageGeneration': {
        type: 'agents.setImageGeneration',
        choice: { mode: 'automatic', fallback: null },
    },
    'agents.setPermission': { type: 'agents.setPermission', preset: 'ask' },
    'settings.setDelegation': { type: 'settings.setDelegation', settings: { preferParentProvider: true } },
    'settings.setWorkflowConcurrency': { type: 'settings.setWorkflowConcurrency', value: 4 },
    'settings.setThreadLimit': { type: 'settings.setThreadLimit', key: 'maxThreadDepth', value: 4 },
    'settings.setRunConcurrency': { type: 'settings.setRunConcurrency', key: 'maxRunsPerProvider', value: 8 },
    'settings.setBranchPrefix': { type: 'settings.setBranchPrefix', prefix: 'clowdy' },
    'settings.setMemory': { type: 'settings.setMemory', enabled: true },
    'settings.setWorktreeStart': { type: 'settings.setWorktreeStart', value: 'base' },
    'settings.setLocalWork': { type: 'settings.setLocalWork', enabled: true },
    'settings.setAutopilotProfiles': { type: 'settings.setAutopilotProfiles', profiles: {} },
    'settings.takePreferences': { type: 'settings.takePreferences', delegation: {}, autopilotProfiles: {} },
    'skills.setEnabled': { type: 'skills.setEnabled', name: 'user:deploy', enabled: true },
    'mcp.upsert': {
        type: 'mcp.upsert',
        server: { name: 'docs', transport: 'stdio', command: 'npx', args: ['docs'] },
    },
    'mcp.setEnabled': { type: 'mcp.setEnabled', id: 'mcp_1', enabled: true },
    'mcp.remove': { type: 'mcp.remove', id: 'mcp_1' },
    'automation.cancel': { type: 'automation.cancel', runId: 'atr_1', reason: 'Stop' },
    'automation.retry': { type: 'automation.retry', runId: 'atr_1' },
};

/**
 * Every `HttpTransport` method expected to work identically over the relay, paired with a sample invocation.
 * Adding a method to `HttpTransport` fails the parity test until it is placed here or in `LOCAL_ONLY_HTTP_METHODS`.
 */
const ADMITTED_HTTP_METHODS: Record<string, (t: TestHttpTransport) => Promise<unknown>> = {
    getDeviceBrowserTabs: t => t.getDeviceBrowserTabs('prj_1'),
    deviceBrowserTab: t => t.deviceBrowserTab('prj_1', { action: 'close', tabId: 'tab_1' }),
    getRootSnapshot: t => t.getRootSnapshot(),
    getProjectsInfo: t => t.getProjectsInfo('prj_1'),
    getFolderRemovalPreview: t => t.getFolderRemovalPreview('prj_1', 'fld_1'),
    getFolderGit: t => t.getFolderGit('prj_1', 'fld_1'),
    getGitHead: t => t.getGitHead('prj_1', PLACE),
    getGitStatus: t => t.getGitStatus('prj_1', PLACE),
    getGitHistory: t => t.getGitHistory('prj_1', PLACE, { limit: 10 }),
    getGitChanges: t => t.getGitChanges('prj_1', PLACE, 'all'),
    getGitFile: t => t.getGitFile('prj_1', PLACE, 'branch', 'src/app.ts'),
    getGitViewed: t => t.getGitViewed('prj_1', PLACE, 'uncommitted'),
    setGitViewed: t => t.setGitViewed('prj_1', PLACE, 'uncommitted', 'src/app.ts', 'rev_1'),
    clearGitViewed: t => t.clearGitViewed('prj_1', PLACE, 'uncommitted', 'src/app.ts'),
    commitGit: t => t.commitGit('prj_1', PLACE, ['src/app.ts'], 'feat: parity'),
    generateGitMessage: t => t.generateGitMessage('prj_1', PLACE, ['src/app.ts']),
    createGitPullRequest: t =>
        t.createGitPullRequest('prj_1', PLACE, {
            branch: 'feat',
            commit: SHA,
            base: { name: 'main', commit: SHA },
        }),
    discardGit: t => t.discardGit('prj_1', PLACE, ['src/app.ts']),
    initGit: t => t.initGit('prj_1', { folderId: 'fld_1' }),
    getGitHubAccount: t => t.getGitHubAccount(),
    getGitHubAppStatus: t => t.getGitHubAppStatus(),
    startGitHubAppAuthorization: t => t.startGitHubAppAuthorization(),
    cancelGitHubAppAuthorization: t => t.cancelGitHubAppAuthorization(),
    disconnectGitHubApp: t => t.disconnectGitHubApp(),
    getGitHubRepositoryAccess: t => t.getGitHubRepositoryAccess('prj_1', PLACE),
    setGitHubRepositoryAccessMode: t =>
        t.setGitHubRepositoryAccessMode('prj_1', PLACE, 'native', { owner: 'acme', name: 'app' }),
    getGitHubSetup: t => t.getGitHubSetup(),
    installGitHubTool: t => t.installGitHubTool('gh'),
    startGitHubSignIn: t => t.startGitHubSignIn(),
    cancelGitHubSignIn: t => t.cancelGitHubSignIn(),
    getGitLabSetup: t => t.getGitLabSetup(),
    installGitLab: t => t.installGitLab(),
    startGitLabSignIn: t => t.startGitLabSignIn('gitlab.com'),
    cancelGitLabSignIn: t => t.cancelGitLabSignIn(),
    addGitLabHost: t => t.addGitLabHost('gitlab.example.com'),
    removeGitLabHost: t => t.removeGitLabHost('gitlab.example.com'),
    getDeviceTools: t => t.getDeviceTools(),
    installDeviceTool: t => t.installDeviceTool('bun'),
    ignoreDeviceTool: t => t.ignoreDeviceTool('bun', true),
    getGitIdentity: t => t.getGitIdentity(),
    saveGitIdentity: t => t.saveGitIdentity({ name: 'Dana', email: 'dana@example.com' }),
    getSshKey: t => t.getSshKey('rsa'),
    createSshKey: t => t.createSshKey('rsa'),
    rotateSshKey: t => t.rotateSshKey({ path: '~/.ssh/id_ed25519', publicKey: 'ssh-ed25519 AAAA' }),
    getGitLabAccount: t => t.getGitLabAccount('gitlab.com'),
    publishGit: t => t.publishGit('prj_1', PLACE, { name: 'app', private: true }),
    fetchGit: t => t.fetchGit('prj_1', PLACE),
    getGitCloneTarget: t => t.getGitCloneTarget('https://github.com/acme/app.git'),
    listDirectories: t => t.listDirectories('/tmp'),
    cloneGit: t => t.cloneGit({ url: 'https://github.com/acme/app.git', path: '/tmp/app' }),
    syncGit: t => t.syncGit('prj_1', PLACE, { branch: 'main' }),
    pullGit: t => t.pullGit('prj_1', PLACE),
    pushGit: t => t.pushGit('prj_1', PLACE),
    updateGit: t => t.updateGit('prj_1', PLACE),
    abortGit: t => t.abortGit('prj_1', PLACE),
    getGitBranches: t => t.getGitBranches('prj_1', PLACE),
    deleteGitBranch: t => t.deleteGitBranch('prj_1', PLACE, { action: 'preview', branch: 'old' }),
    switchGitBranch: t => t.switchGitBranch('prj_1', { folderId: 'fld_1' }, 'main'),
    listGitStashes: t => t.listGitStashes('prj_1', PLACE),
    saveGitStash: async t => {
        await t.saveGitStash('prj_1', { ...PLACE, branch: 'main', commit: SHA });
        await t.saveGitStash('prj_1', { ...PLACE, branch: 'main', commit: SHA, paths: ['src/app.ts'] });
    },
    getGitStashFile: t => t.getGitStashFile('prj_1', PLACE, STASH, 'src/app.ts'),
    getGitStashDiff: t => t.getGitStashDiff('prj_1', PLACE, STASH),
    restoreGitStash: t => t.restoreGitStash('prj_1', PLACE, STASH),
    deleteGitStash: t => t.deleteGitStash('prj_1', PLACE, STASH),
    createGitBranch: t => t.createGitBranch('prj_1', PLACE, 'feat', { start: 'current' }),
    branchMergeGit: t =>
        t.branchMergeGit('prj_1', PLACE, {
            action: 'preview',
            direction: 'into',
            current: 'main',
            branch: 'feat',
        }),
    getWorktreeRemovalStatus: t => t.getWorktreeRemovalStatus('prj_1', 'op_1'),
    getWorktreeRemovalOptions: t => t.getWorktreeRemovalOptions('prj_1', 'fld_1', 'wsp_1'),
    getProjectWorktrees: t => t.getProjectWorktrees('prj_1'),
    getGitPullRequest: t => t.getGitPullRequest('prj_1', PLACE),
    getPullRequestTitle: t => t.getPullRequestTitle('prj_1', 'https://github.com/acme/app/pull/1'),
    getPullRequestCi: t => t.getPullRequestCi('prj_1', 'https://github.com/acme/app/pull/1'),
    rerunPullRequestCi: t => t.rerunPullRequestCi('prj_1', 'https://github.com/acme/app/pull/1'),
    getGitBranchPullRequests: t => t.getGitBranchPullRequests('prj_1', 'fld_1', 'main'),
    setGitPullRequestArchived: t =>
        t.setGitPullRequestArchived('prj_1', {
            folderId: 'fld_1',
            branch: 'main',
            number: 1,
            archived: true,
            repo: { host: 'github.com', owner: 'acme', name: 'app' },
        }),
    getChatPullRequests: t => t.getChatPullRequests('prj_1', 'cht_1'),
    linkChatPullRequest: t => t.linkChatPullRequest('prj_1', 'cht_1', 'https://github.com/acme/app/pull/1', 'main'),
    unlinkChatPullRequest: t => t.unlinkChatPullRequest('prj_1', 'cht_1', 'https://github.com/acme/app/pull/1'),
    getChatOutputs: t => t.getChatOutputs('prj_1', 'cht_1'),
    removeChatOutput: t => t.removeChatOutput('prj_1', 'cht_1', 'cho_1'),
    getChatCi: t => t.getChatCi('prj_1', 'cht_1'),
    rerunChatCi: t => t.rerunChatCi('prj_1', 'cht_1', 'cci_1'),
    getChatWorkspaceRemoval: t => t.getChatWorkspaceRemoval('cht_1'),
    getProjectSnapshot: t => t.getProjectSnapshot('prj_1', { omitTasks: true, omitResults: true }),
    getChildResults: t => t.getChildResults('run_1'),
    getPromptSuggestion: t => t.getPromptSuggestion('run_1'),
    getHistory: t => t.getHistory('run_1'),
    getHistoryChanges: t => t.getHistoryChanges('run_1', '1:1:a'),
    getItems: t => t.getItems({ chatId: 'cht_1' }, 0),
    getDocsTree: t => t.getDocsTree('prj_1'),
    getProjectFiles: t => t.getProjectFiles('prj_1', 'app', 20),
    resolvePath: t => t.resolvePath('prj_1', PLACE, 'src/app.ts'),
    getImageAtPath: t => t.getImageAtPath('prj_1', PLACE, 'src/logo.png'),
    createFilePreview: t => t.createFilePreview('prj_1', PLACE, 'layout.html'),
    getFileAtPath: t => t.getFileAtPath('prj_1', PLACE, '/tmp/report.pdf'),
    uploadAttachment: t => t.uploadAttachment('prj_1', new File(['hi'], 'hi.txt', { type: 'text/plain' })),
    getAttachment: t => t.getAttachment('prj_1', 'att_1'),
    getToolImage: t => t.getToolImage('run_1', 'itm_1', 'img_1'),
    getProjectIcon: t => t.getProjectIcon('prj_1'),
    deleteAttachment: t => t.deleteAttachment('prj_1', 'att_1'),
    getAnnotationDraftState: t => t.getAnnotationDraftState('prj_1', 'cht_1'),
    replaceAnnotationDraftState: t => t.replaceAnnotationDraftState('prj_1', 'cht_1', { revision: 1, annotations: [] }),
    deleteAnnotationDraft: t => t.deleteAnnotationDraft('prj_1', NEW_CHAT_DRAFT),
    getAnnotationDraft: t => t.getAnnotationDraft('prj_1', NEW_CHAT_DRAFT),
    acquireAnnotationCapture: t => t.acquireAnnotationCapture('prj_1', 'cht_1', 'pin_1'),
    getAnnotationCaptureStatus: t => t.getAnnotationCaptureStatus('prj_1', 'cht_1', 'pin_1'),
    getAnnotationCapture: t => t.getAnnotationCapture('prj_1', 'cht_1', 'pin_1'),
    releaseAnnotationCapture: t => t.releaseAnnotationCapture('prj_1', 'cht_1', 'pin_1'),
    cancelAnnotationCapture: t => t.cancelAnnotationCapture('prj_1', 'cht_1', 'pin_1'),
    uploadAnnotationImage: t =>
        t.uploadAnnotationImage('prj_1', 'cht_1', 'pin_1', new File(['png'], 'shot.png', { type: 'image/png' })),
    getAnnotationImage: t => t.getAnnotationImage('prj_1', 'cht_1', 'att_1'),
    getSkills: t => t.getSkills('prj_1'),
    getMcp: t => t.getMcp('prj_1'),
    createMcpProviderConfig: t => t.createMcpProviderConfig({ providerId: 'claude', projectId: 'prj_1' }),
    probeMcp: t => t.probeMcp({ id: 'linear', projectId: 'prj_1' }),
    startMcpOAuth: t => t.startMcpOAuth({ id: 'linear', redirectUri: 'http://127.0.0.1:4321/cb' }),
    finishMcpOAuth: t => t.finishMcpOAuth({ state: 'st_1', code: 'code_1' }),
    signOutMcp: t => t.signOutMcp({ id: 'linear' }),
    getPowerSettings: t => t.getPowerSettings(),
    getAgentIsolationSettings: t => t.getAgentIsolationSettings(),
    setAgentIsolationPolicy: t => t.setAgentIsolationPolicy(DEFAULT_AGENT_ISOLATION_POLICY),
    setSleepMode: t => t.setSleepMode('while-working'),
    hostedBrowser: t => t.hostedBrowser('prj_1', { action: 'frame', sessionId: DRAFT_UUID }),
    resolveHostedRunTarget: t => t.resolveHostedRunTarget('prj_1', { runId: 'run_1', tabId: 'tab_1', place: PLACE }),
    openHostedBrowserTarget: t =>
        t.openHostedBrowserTarget('prj_1', {
            sessionId: DRAFT_UUID,
            url: 'http://localhost:3000/',
            place: PLACE,
        }),
    selectHostedBrowserTarget: t =>
        t.selectHostedBrowserTarget('prj_1', { sessionId: DRAFT_UUID, tabId: 'tab_1', place: PLACE }),
    getHostedBrowserSetup: t => t.getHostedBrowserSetup(),
    installHostedBrowser: t => t.installHostedBrowser(),
    getGitAutoSync: t => t.getGitAutoSync(),
    setGitAutoSync: t => t.setGitAutoSync(true),
    getGitSmartMode: t => t.getGitSmartMode(),
    setGitSmartMode: t => t.setGitSmartMode({ enabled: true, autoUpdateInterval: '1h' }),
    getWorktreeCleanup: t => t.getWorktreeCleanup(),
    setWorktreeCleanup: t => t.setWorktreeCleanup('1d'),
    getPullRequestAttribution: t => t.getPullRequestAttribution(),
    setPullRequestAttribution: t => t.setPullRequestAttribution(true),
    getServerReleaseChannel: t => t.getServerReleaseChannel(),
    setServerReleaseChannel: t => t.setServerReleaseChannel('dev'),
    getArchiveRetention: t => t.getArchiveRetention(),
    setArchiveRetention: t => t.setArchiveRetention(7),
    previewArchiveRetention: t => t.previewArchiveRetention(7),
    discoverSpaceFolders: t =>
        t.discoverSpaceFolders({ backendId: 'b_1', spaceId: 'spc_1', folders: [{ id: 'f_1', git: null }] }),
    attachSpaceFolders: t =>
        t.attachSpaceFolders({
            backendId: 'b_1',
            spaceId: 'spc_1',
            spaceName: 'Space',
            folders: [{ id: 'f_1', name: 'App', git: null, path: '/tmp/app' }],
        }),
    resetSpaceFolder: t =>
        t.resetSpaceFolder!({
            backendId: 'b_1',
            spaceId: 'spc_1',
            spaceName: 'Space',
            folders: [{ id: 'f_1', name: 'App', git: null, previousPath: '/tmp/app' }],
        }),
    placeSpaceFolders: t =>
        t.placeSpaceFolders({
            backendId: 'b_1',
            spaceId: 'spc_1',
            spaceName: 'Space',
            folders: [{ id: 'f_1', name: 'App', git: null }],
        }),
    updateChatReadState: t => t.updateChatReadState('prj_1', { seedSince: 1 }),
    upsertComposerDraft: t => t.upsertComposerDraft('prj_1', 'cht_1', { chatId: 'cht_1', doc: EMPTY_DOC, files: [] }),
    deleteComposerDraft: t => t.deleteComposerDraft('prj_1', 'cht_1'),
    upsertNewChatDraft: t =>
        t.upsertNewChatDraft('prj_1', 'drf_1', {
            folderId: 'fld_1',
            workspace: null,
            doc: EMPTY_DOC,
            files: [],
            attachments: [],
        }),
    deleteNewChatDraft: t => t.deleteNewChatDraft('prj_1', 'drf_1'),
    saveProjectUiOrder: t =>
        t.saveProjectUiOrder('prj_1', {
            worktreeOrder: [],
            worktreeCreations: {},
            worktreeMoves: [],
            chatOrder: [],
        }),
    saveProjectWorktreeNames: t => t.saveProjectWorktreeNames('prj_1', { names: [{ keys: ['path'], name: 'Dev' }] }),
    getDatabaseInfo: t => t.getDatabaseInfo(),
    compactDatabase: t => t.compactDatabase(),
    getUsage: t => t.getUsage(),
    getHealth: t => t.getHealth(),
    getAgents: t => t.getAgents(),
    sudoRequests: t => t.sudoRequests(),
    answerSudoRequest: t => t.answerSudoRequest('sud_1', { allow: true, password: 'secret', remember: 'once' }),
    getAgentModels: t => t.getAgentModels('claude', true),
    listTerminals: t => t.listTerminals(),
    createTerminal: t => t.createTerminal({ projectId: 'prj_1', folderId: 'fld_1', cols: 80, rows: 24 }),
    createSignInTerminal: t => t.createSignInTerminal('claude', { cols: 80, rows: 24 }),
    listServers: t => t.listServers('prj_1', PLACE),
    startServer: t => t.startServer('prj_1', PLACE, 'web'),
    stopServer: t => t.stopServer('prj_1', PLACE, 'web'),
    closeTerminal: t => t.closeTerminal('trm_1'),
};

/** Intentionally local-only `HttpTransport` methods, each with a reason and verified refused by the relay. */
const LOCAL_ONLY_HTTP_METHODS: Record<
    string,
    { reason: string; invoke: (t: TestHttpTransport) => Promise<unknown>; clientSideRefusal?: boolean }
> = {
    getGitAvatar: {
        reason: 'Raw raster avatar proxy stays local HTTP-only; remote views fall back to initials',
        invoke: t => t.getGitAvatar('dev@example.com'),
    },
    getBrowserSettings: {
        reason: 'Built-in browser belongs to this computer desktop shell',
        invoke: t => t.getBrowserSettings(),
    },
    setBrowserSiteAccess: {
        reason: 'Built-in browser belongs to this computer desktop shell',
        invoke: t => t.setBrowserSiteAccess('ask', DRAFT_UUID),
    },
    setBrowserEnabled: {
        reason: 'Built-in browser belongs to this computer desktop shell',
        invoke: t => t.setBrowserEnabled(true, DRAFT_UUID),
    },
    getBackendWorker: {
        reason: 'Backend pairing and memberships stay on the device itself',
        invoke: t => t.getBackendWorker(),
    },
    verifyBackendWorkerLinks: {
        reason: 'Backend pairing and memberships stay on the device itself',
        invoke: t => t.verifyBackendWorkerLinks(),
    },
    pairBackendWorker: {
        reason: 'Pairing redeems a credential on the device itself',
        invoke: t => t.pairBackendWorker({ url: 'https://cloud.example', code: 'CODE' }),
    },
    leaveBackendWorker: {
        reason: 'Leaving a backend removes the credential on the device itself',
        invoke: t => t.leaveBackendWorker('b_1'),
    },
    linkProjectToBackend: {
        reason: 'Direct worker linking stays local; remote devices link via project.add with verified backend scope',
        invoke: t => t.linkProjectToBackend('prj_1', { backendId: 'b_1', spaceId: 'spc_1' }),
    },
    listPhysicalClientTrustRequests: {
        reason: 'Client trust approval must happen on the physical device',
        invoke: t => t.listPhysicalClientTrustRequests('b_1'),
        clientSideRefusal: true,
    },
    showPhysicalClientTrustCode: {
        reason: 'Client trust codes are shown only on the physical device',
        invoke: t => t.showPhysicalClientTrustCode('b_1', 'req_1'),
        clientSideRefusal: true,
    },
};

describe('HttpTransport <-> relay policy parity', () => {
    it('classifies every CommandType in commandSchema and validates owner/member/local-only admission', async () => {
        const schemaTypes = commandSchema.options.map(option => option.shape.type.value).sort();
        expect(Object.keys(SAMPLE_COMMANDS).sort()).toEqual(schemaTypes);
        expect(Object.keys(BACKEND_WORKSPACE_COMMAND_POLICY).sort()).toEqual(schemaTypes);

        for (const type of schemaTypes as CommandType[]) {
            const policy = BACKEND_WORKSPACE_COMMAND_POLICY[type];
            const { transport, recorded } = createRecorder(false);
            const requestId = `parity-cmd-${type.replaceAll('.', '-')}`;
            const command = { ...SAMPLE_COMMANDS[type], requestId } as CommandInput;
            await transport.command(command);
            expect(recorded).toHaveLength(1);
            const sent = recorded[0]!;
            expect(sent.method).toBe('POST');
            expect(sent.target).toBe('/v1/commands');
            expect(classifyBackendWorkspaceRoute('POST', '/v1/commands', 'http')?.operation).toBe('workspace-command');

            if (policy.access === 'local-only') {
                expect(policy.reason.trim().length).toBeGreaterThan(0);
                expect(validateBackendWorkspaceJsonBody('workspace-command', sent.body!, true)).toEqual({
                    ok: false,
                    reason: 'local_only',
                    message: policy.reason,
                    requestId,
                });
                continue;
            }

            expect(validateBackendWorkspaceJsonBody('workspace-command', sent.body!, true)).toEqual({
                ok: true,
                canonical: expect.any(String),
            });
            const memberResult = validateBackendWorkspaceJsonBody('workspace-command', sent.body!, false);
            if (policy.access === 'owner') {
                expect(memberResult).toEqual({
                    ok: false,
                    reason: 'owner_only',
                    message: 'Only the machine owner can run this command',
                    requestId,
                });
            } else {
                expect(memberResult).toEqual({ ok: true, canonical: expect.any(String) });
            }
        }

        // `run.decide` with `allow_always` remains owner-only even though `run.decide` is member-accessible.
        expect(
            validateBackendWorkspaceJsonBody(
                'workspace-command',
                JSON.stringify({
                    requestId: 'parity-allow-always',
                    type: 'run.decide',
                    runId: 'run_1',
                    approvalId: 'apr_1',
                    decision: 'allow_always',
                }),
                false
            )
        ).toEqual({
            ok: false,
            reason: 'owner_only',
            message: 'Only the machine owner can run this command',
            requestId: 'parity-allow-always',
        });
    });

    it('covers every HttpTransport RPC method and verifies each admitted request passes the relay classifier and body validator', async () => {
        const covered = new Set([
            ...Object.keys(ADMITTED_HTTP_METHODS),
            ...Object.keys(LOCAL_ONLY_HTTP_METHODS),
            'command',
        ]);
        const missing = [...ASYNC_TRANSPORT_METHODS].filter(name => !covered.has(name));
        const extra = [...covered].filter(name => !ASYNC_TRANSPORT_METHODS.has(name));
        expect(missing).toEqual([]);
        expect(extra).toEqual([]);

        for (const [name, invoke] of Object.entries(ADMITTED_HTTP_METHODS)) {
            const { transport, recorded } = createRecorder(false);
            await invoke(transport);
            expect(recorded.length, `${name} should emit at least one request`).toBeGreaterThan(0);
            for (const req of recorded) {
                const route = classifyBackendWorkspaceRoute(req.method, req.target, req.transport);
                expect(
                    route,
                    `${name}: ${req.method} ${req.target} (${req.transport}) must be admitted`
                ).not.toBeNull();
                expect(BACKEND_WORKSPACE_LIVE_OPERATIONS).toContain(route!.operation);
                const spec = getBackendWorkspaceOperation(route!.operation);
                if (spec.body === 'json') {
                    expect(
                        validateBackendWorkspaceJsonBody(route!.operation, req.body ?? '', true),
                        `${name}: JSON body for ${route!.operation} must validate`
                    ).toMatchObject({ ok: true });
                }
            }
        }

        for (const [name, entry] of Object.entries(LOCAL_ONLY_HTTP_METHODS)) {
            expect(entry.reason.trim().length).toBeGreaterThan(0);
            const { transport, recorded } = createRecorder(false);
            if (entry.clientSideRefusal) {
                await expect(entry.invoke(transport)).rejects.toMatchObject({ status: 403 });
                expect(recorded).toEqual([]);
                continue;
            }
            await entry.invoke(transport);
            expect(recorded.length, `${name} should emit a request when invoked`).toBeGreaterThan(0);
            for (const req of recorded) {
                for (const kind of ['http', 'sse', 'websocket'] as const) {
                    expect(
                        classifyBackendWorkspaceRoute(req.method, req.target, kind),
                        `${name}: ${req.method} ${req.target} must stay refused on ${kind}`
                    ).toBeNull();
                }
            }
        }
    });

    it('admits every ProjectFileSystem operation and WebSocket route built by HttpTransport', async () => {
        const { transport, recorded } = createRecorder(false);
        const fs = transport.fileSystem('prj_1', 'fld_1', 'wsp_1');
        await fs.list('src', 2);
        await fs.read('src/app.ts');
        await fs.write('src/app.ts', 'hello');
        await fs.createDirectory('src/new');
        await fs.move([{ from: 'a.ts', to: 'b.ts' }]);
        await fs.copy([{ from: 'b.ts', to: 'c.ts' }]);
        await fs.delete(['c.ts']);
        await fs.search!({ query: 'hello' }, new AbortController().signal);

        expect(recorded.length).toBeGreaterThanOrEqual(8);
        for (const req of recorded) {
            const route = classifyBackendWorkspaceRoute(req.method, req.target, req.transport);
            expect(route, `fs ${req.method} ${req.target} must be admitted`).not.toBeNull();
            const spec = getBackendWorkspaceOperation(route!.operation);
            if (spec.body === 'json') {
                expect(validateBackendWorkspaceJsonBody(route!.operation, req.body ?? '', true)).toMatchObject({
                    ok: true,
                });
            }
        }

        // WebSocket targets built by HttpTransport: interactive, terminal stream, and file-watch socket.
        expect(classifyBackendWorkspaceRoute('GET', '/v1/interactive?protocol=2', 'websocket')?.operation).toBe(
            'interactive'
        );
        expect(classifyBackendWorkspaceRoute('GET', '/v1/terminals/trm_1/stream', 'websocket')?.operation).toBe(
            'terminal-stream'
        );
        expect(
            classifyBackendWorkspaceRoute(
                'GET',
                '/v1/projects/prj_1/fs/watch-socket?folderId=fld_1&workspaceId=wsp_1',
                'websocket'
            )?.operation
        ).toBe('fs-watch-socket');
    });
});

describe('file preview capability negotiation', () => {
    it('advertises direct daemon support and respects remote operation advertisements', () => {
        for (const [options, expected] of [
            [{ isLocal: true }, true],
            [{ isLocal: false }, true],
            [{ backendTunnel: true }, false],
            [{ backendTunnel: true, workspaceOperations: ['fs-preview'] }, true],
            [{ isLocal: true, workspaceOperations: [] }, false],
            [{ isLocal: false, workspaceOperations: ['fs-read'] }, false],
        ] as const) {
            const transport = new TestHttpTransport({ url: 'http://127.0.0.1:4310', token: 'test', ...options });
            expect(transport.capabilities.filePreview).toBe(expected);
            transport.setAddress({ url: 'http://127.0.0.1:4311', token: 'test', workspaceOperations: ['fs-preview'] });
            expect(transport.capabilities.filePreview).toBe(true);
            transport.setAddress({ url: 'http://127.0.0.1:4311', token: 'test', workspaceOperations: [] });
            expect(transport.capabilities.filePreview).toBe(false);
            transport.close();
        }
    });
});

it('exposes agent isolation through a relay that supports both policy operations', () => {
    const transport = new TestHttpTransport({
        url: 'http://127.0.0.1:4310',
        token: 'test',
        backendTunnel: true,
        workspaceOperations: ['agent-isolation-get', 'agent-isolation-set'],
    });
    expect(transport.capabilities.agentIsolation).toBe(true);

    transport.setAddress({
        url: 'http://127.0.0.1:4311',
        token: 'test',
        workspaceOperations: ['agent-isolation-get'],
    });
    expect(transport.capabilities.agentIsolation).toBe(false);
    transport.close();
});
