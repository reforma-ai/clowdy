import type { Database } from 'bun:sqlite';

// References are historical dimensions. Deleting source rows, including a space, leaves its observations intact.
export const ACTIVITY_JOURNAL_SCHEMA = `
    CREATE TABLE IF NOT EXISTS activity_collection (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        started_at INTEGER NOT NULL
    );
    INSERT OR IGNORE INTO activity_collection (id, started_at) VALUES (1, CAST(unixepoch('subsec') * 1000 AS INTEGER));
    CREATE TABLE IF NOT EXISTS activity_events (
        id INTEGER PRIMARY KEY,
        at INTEGER NOT NULL,
        kind TEXT NOT NULL,
        project_id TEXT NOT NULL,
        folder_id TEXT,
        workspace_id TEXT,
        workspace_ready INTEGER,
        chat_id TEXT,
        run_id TEXT,
        task_id TEXT,
        owner_backend_id TEXT,
        owner_user_id TEXT,
        data TEXT NOT NULL CHECK (json_valid(data))
    );
    CREATE INDEX IF NOT EXISTS activity_events_at ON activity_events(at);
`;

type ActivityFact =
    | { kind: 'chat.created'; chatKind: 'root' | 'side' | 'thread' | 'workflow' }
    | { kind: 'chat.archived' | 'chat.restored' | 'chat.message' | 'chat.message.edited' | 'workspace.ready' }
    | { kind: 'task.created'; status: string }
    | { kind: 'task.transition'; from: string; to: string }
    | {
          kind: 'run.created';
          status: string;
          engine?: string;
          model?: string;
          runKind: 'orchestrator' | 'thread' | 'workflow' | 'native';
      }
    | {
          kind: 'run.transition';
          from: string;
          to: string;
          engine?: string;
          model?: string;
          failureCode?: string;
          awaitingUser?: boolean;
          usageLimited?: boolean;
      }
    | {
          kind: 'run.usage';
          engine?: string;
          model?: string;
          inputTokens?: number;
          outputTokens?: number;
          cacheInputTokens?: number;
          cacheReadTokens?: number;
          cacheWriteTokens?: number;
          costUsd?: number;
      };

type Activity = ActivityFact & {
    at: number;
    projectId: string;
    chatId?: string;
    runId?: string;
    taskId?: string;
    folderId?: string | null;
    workspaceId?: string | null;
    ownerBackendId?: string | null;
    ownerUserId?: string | null;
    /** An explicit run directory overrides the chat's place. Null means it has no registered place. */
    executionPlace?: { folderId: string; workspaceId?: string; workspaceReady?: boolean } | null;
};

/** Keep only the fields reported by the journal, even when a caller passes a larger object. */
function activityData(fact: ActivityFact) {
    switch (fact.kind) {
        case 'chat.created':
            return { chatKind: fact.chatKind };
        case 'task.created':
            return { status: fact.status };
        case 'task.transition':
            return { from: fact.from, to: fact.to };
        case 'run.created':
            return { status: fact.status, engine: fact.engine, model: fact.model, runKind: fact.runKind };
        case 'run.transition':
            return {
                from: fact.from,
                to: fact.to,
                engine: fact.engine,
                model: fact.model,
                failureCode: fact.failureCode,
                awaitingUser: fact.awaitingUser,
                usageLimited: fact.usageLimited,
            };
        case 'run.usage':
            return {
                engine: fact.engine,
                model: fact.model,
                inputTokens: fact.inputTokens,
                outputTokens: fact.outputTokens,
                cacheInputTokens: fact.cacheInputTokens,
                cacheReadTokens: fact.cacheReadTokens,
                cacheWriteTokens: fact.cacheWriteTokens,
                costUsd: fact.costUsd,
            };
        default:
            return {};
    }
}

/** Record alongside the source write. Resolve the place and owner now so moves and cleanups cannot rewrite history. */
export function recordActivity(db: Database, event: Activity): void {
    db.query(`
        INSERT INTO activity_events (
            at, kind, project_id, folder_id, workspace_id, workspace_ready, chat_id, run_id, task_id,
            owner_backend_id, owner_user_id, data
        )
        SELECT $at, $kind, $projectId,
            CASE WHEN $overridePlace THEN $executionFolderId ELSE
                COALESCE($folderId, w.folder_id, c.folder_id, CASE WHEN c.id IS NOT NULL THEN (
                    SELECT id FROM project_folders WHERE project_id = $projectId ORDER BY position, id LIMIT 1
                ) END)
            END,
            CASE WHEN $overridePlace THEN $executionWorkspaceId ELSE COALESCE($workspaceId, c.workspace_id) END,
            CASE WHEN $overridePlace THEN $executionWorkspaceReady ELSE w.ready END,
            COALESCE($chatId, c.id), $runId, $taskId,
            COALESCE($ownerBackendId, c.owner_backend_id, w.owner_backend_id),
            COALESCE($ownerUserId, c.owner_user_id, w.owner_user_id),
            $data
        FROM (SELECT 1)
        LEFT JOIN runs r ON r.id = $runId AND r.project_id = $projectId
        LEFT JOIN runs root ON root.id = r.root_run_id AND root.project_id = $projectId
        LEFT JOIN chats c ON c.id = COALESCE($chatId, r.chat_id, root.chat_id) AND c.project_id = $projectId
        LEFT JOIN workspaces w ON w.id = COALESCE($workspaceId, c.workspace_id) AND w.project_id = $projectId
    `).run({
        $at: event.at,
        $kind: event.kind,
        $projectId: event.projectId,
        $chatId: event.chatId ?? null,
        $runId: event.runId ?? null,
        $taskId: event.taskId ?? null,
        $folderId: event.folderId ?? null,
        $workspaceId: event.workspaceId ?? null,
        $ownerBackendId: event.ownerBackendId ?? null,
        $ownerUserId: event.ownerUserId ?? null,
        $overridePlace: event.executionPlace !== undefined ? 1 : 0,
        $executionFolderId: event.executionPlace?.folderId ?? null,
        $executionWorkspaceId: event.executionPlace?.workspaceId ?? null,
        $executionWorkspaceReady: event.executionPlace?.workspaceReady ?? null,
        $data: JSON.stringify(activityData(event)),
    });
}
