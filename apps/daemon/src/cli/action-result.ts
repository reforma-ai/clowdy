function fields(value: unknown, keys: readonly string[]): Record<string, unknown> | undefined {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const record = value as Record<string, unknown>;
    return Object.fromEntries(keys.filter(key => Object.hasOwn(record, key)).map(key => [key, record[key]]));
}

/** Default receipts for writes. Read results and explicit JSON keep the full response. */
export function actionResultText(tool: string, result: unknown): string | undefined {
    if (!result || typeof result !== 'object' || Array.isArray(result)) {
        return tool === 'board_post' ? '' : undefined;
    }
    const value = result as Record<string, unknown>;
    if (tool === 'board_post') {
        if (value.broadcast && typeof value.broadcast === 'object' && !Array.isArray(value.broadcast)) {
            return JSON.stringify({
                ...(typeof value.text === 'string' && { text: value.text }),
                ...(value.truncated === true && { truncated: true }),
                broadcast: value.broadcast,
            });
        }
        return '';
    }

    switch (tool) {
        case 'task_create':
        case 'task_update':
        case 'task_link':
        case 'task_location_add':
        case 'task_location_update':
        case 'task_location_remove': {
            const task = fields(value.task, ['id', 'key', 'title', 'status']);
            if (!task) return undefined;
            const location = fields(value.location, ['id', 'path', 'prUrl']);
            return JSON.stringify({ task, ...(location && { location }) });
        }
        case 'task_comment':
            return JSON.stringify({ comment: fields(value.comment, ['id']), total: value.total });
        case 'task_claim':
        case 'task_release':
            return JSON.stringify({ claim: fields(value.claim, ['id', 'state']) });
        case 'task_start':
            return JSON.stringify(fields(value, ['chatId', 'runId', 'worktree', 'preparation']));
        case 'thread_spawn':
            return JSON.stringify(fields(value, ['threadId', 'runId', 'title', 'state', 'worktree']));
        case 'workflow_run':
            return JSON.stringify(fields(value, ['runId', 'state']));
        case 'automation_run':
            return JSON.stringify(
                fields(value, [
                    'runId',
                    'state',
                    'automationName',
                    'automation',
                    'task',
                    'device',
                    'waitsFor',
                    'error',
                    'subject',
                    'warnings',
                ])
            );
        case 'automation_cancel':
        case 'automation_retry':
        case 'automation_again':
            return JSON.stringify(fields(value, ['runId', 'state', 'waitsFor', 'cancelRequested', 'deviceOnline']));
        case 'automation_reply':
            return JSON.stringify(fields(value, ['to', 'url']));
        case 'automation_done':
            return JSON.stringify(fields(value, ['runId', 'stepId', 'result']));
        case 'automation_stop':
            return JSON.stringify(fields(value, ['runId', 'stepId', 'state', 'reason']));
        case 'git_post_commit':
            if (value.synced === true && typeof value.branch === 'string') {
                return `[clowdy] Synced ${value.branch} to origin`;
            }
            if (typeof value.error === 'string') {
                return `[clowdy] Commit created locally; auto-push failed: ${value.error}`;
            }
            return '';
        case 'git_pr_create':
        case 'git_pr_comment':
            return typeof value.url === 'string' ? value.url : undefined;
        case 'git_pr_list': {
            if (!Array.isArray(value.pullRequests)) return undefined;
            if (value.pullRequests.length === 0) return 'No pull requests found';
            return value.pullRequests
                .map(entry => {
                    const pr = entry as Record<string, unknown>;
                    const tag = pr.draft === true ? 'draft' : String(pr.state ?? 'open');
                    return `#${pr.number} [${tag}] ${pr.title} (${pr.head} -> ${pr.base}, sha ${pr.sha}) ${pr.url}`;
                })
                .join('\n');
        }
        case 'git_pr_merge':
            return typeof value.sha === 'string' ? `Merged ${value.url} as ${value.sha}` : undefined;
        case 'git_workflow_run':
            return typeof value.workflow === 'string' && typeof value.ref === 'string'
                ? `Dispatched ${value.workflow} on ${value.ref}${typeof value.url === 'string' ? ` (${value.url})` : ''}`
                : undefined;
        default:
            return undefined;
    }
}
