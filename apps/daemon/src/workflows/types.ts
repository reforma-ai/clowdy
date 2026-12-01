/** A JSON value: what a workflow's arguments, results and schemas are made of. */
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

/** A JSON Schema in the subset `schema.ts` accepts (spec section 3.4). */
export type JsonSchema = boolean | { [key: string]: JsonValue };

/** One entry of `meta.phases`. */
export interface WorkflowPhase {
    title: string;
    detail?: string;
}

/** What the literal `meta` of a script says (spec section 3.1). */
export interface WorkflowMeta {
    name: string;
    description: string;
    whenToUse?: string;
    phases: WorkflowPhase[];
    inputSchema?: JsonSchema;
    outputSchema?: JsonSchema;
}

/** The options of one `agent()` call after the aliases are folded together (spec section 3.3). */
export interface AgentOptions {
    label?: string;
    phase?: string;
    schema?: JsonSchema;
    role?: 'research' | 'code' | 'review';
    engine?: string;
    model?: string;
    effort?: string;
    isolation?: 'worktree';
    onRestart: 'rerun' | 'fail';
}

/** The limits one run started with, copied from the daemon's configuration (spec section 4.2). `maxActiveRuns` is not here: it is read live. */
export interface WorkflowLimits {
    maxConcurrentAgents: number;
    maxAgentCalls: number;
    runTimeoutMs: number;
    callTimeoutMs: number;
    maxRecoveries: number;
}

/** Where a run stands. The last four are final: a final run is never changed. */
export type WorkflowRunState = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted';

/** Where one call stands. `interrupted` is a call a restart found running. */
export type WorkflowCallState = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted';

/** Whether the origin was told that the run ended. */
export type WorkflowNotice = 'pending' | 'delivered' | 'abandoned';
