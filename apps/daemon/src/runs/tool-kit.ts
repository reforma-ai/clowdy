import { z } from 'zod';

import type { QuestionEntry, QuestionOption } from '@clowdy/protocol';
import type { AutomationService } from '../automations/service';
import type { OrganizationGitHub } from '../backend/worker/organizationGitHub';
import type { BrowserBroker } from '../browser/broker';
import type { HostedAdmissionRuntime } from '../browser/hostedAdmission';
import type { Config } from '../config';
import type { ThreadLimitKey } from '../db/appSettings';
import type { AgentRegistry } from '../engine/acp/registry';
import type { ToolDefinition } from '../engine/types';
import type { AgentGit } from '../git/agentGit';
import type { CreatePullRequests } from '../git/createPullRequest';
import type { GitRemote } from '../git/remote';
import type { GitNetwork } from '../github/gitTransport';
import type { McpService } from '../mcp/service';
import type { Store } from '../store';
import type { WorkflowService } from '../workflows/service';
import type { CiRuns } from './ciRuns';
import type { ImageToolDeps } from './image-tools';
import type { PrTriageService } from './prTriage';
import type { RunService } from './service';
import type { ThreadService } from './threads';

export interface AskQuestionPayload {
    title: string;
    description?: string;
    options: QuestionOption[];
    recommended?: string;
    questions?: QuestionEntry[];
}

export interface ToolDeps {
    browser?: BrowserBroker;
    /** Trusted runtime/target selection; never supplied by agent tool arguments. */
    browserAdmission?: HostedAdmissionRuntime;
    organizationGitHub?: OrganizationGitHub;
    gitNetwork?: GitNetwork;
    gitRemote?: Pick<GitRemote, 'push'>;
    /** The network commands of the agent's git where the repository uses the GitHub App. */
    agentGit?: Pick<AgentGit, 'carry'>;
    /** Pull request and workflow operations through the Clowdy GitHub App. */
    pullRequests?: Pick<CreatePullRequests, 'open' | 'list' | 'comment' | 'merge' | 'dispatchWorkflow' | 'usesApp'>;
    /** Merges the pull request the agent was told is ready, through Clowdy's GitHub access. */
    prTriage?: Pick<PrTriageService, 'mergeReady' | 'isMergeWhenReadyEnabled'>;
    ciRuns?: Pick<CiRuns, 'follow' | 'unfollow'>;
    mcp?: McpService;
    store: Store;
    runs: RunService;
    threads: ThreadService;
    /** Runs the scripts of the `workflow_*` tools. */
    workflows: WorkflowService;
    /** Runs declarative automations (`automation_*` tools). */
    automations?: AutomationService;
    /** Agent registry for permission checks. */
    agents?: AgentRegistry;
    /** The limits the tools tell the agent about and the depth they enforce: the thread limits (`readThreadLimits`) and the `workflow*` settings. */
    config: Pick<
        Config,
        | ThreadLimitKey
        | 'workflowMaxAgentCalls'
        | 'workflowMaxConcurrentAgents'
        | 'workflowRunTimeoutMs'
        | 'workflowCallTimeoutMs'
        | 'systemSkillsDir'
        | 'dataDir'
        | 'workspacesDir'
        | 'timings'
    >;
    /** Generates images with another provider, for a run whose own agent has no image tool. */
    images?: ImageToolDeps;
    directQuestionDefault?: boolean;
    pauseQuestion?: (runId: string, question: AskQuestionPayload) => void;
}

/**
 * A tool with a zod schema: the model's input is checked first and a bad call answers with what to fix. `options.cli` marks a tool that is also a
 * shell command (`ToolDefinition.cli`).
 */
export function defineTool<Schema extends z.ZodType>(
    name: string,
    description: string,
    schema: Schema,
    run: (input: z.infer<Schema>, signal: AbortSignal, directQuestion?: boolean) => Promise<unknown> | unknown,
    options: Pick<ToolDefinition, 'cli' | 'mcpMeta'> = {}
): ToolDefinition {
    return {
        name,
        description,
        inputSchema: z.toJSONSchema(schema, { io: 'input' }) as Record<string, unknown>,
        schema,
        ...options,
        async execute(input, signal, directQuestion) {
            const parsed = schema.safeParse(input);

            if (!parsed.success) {
                throw new Error(`Invalid input for ${name}: ${z.prettifyError(parsed.error)}`);
            }

            return run(parsed.data, signal, directQuestion);
        },
    };
}

/** A task is named by its key (`CLW-3`) in everything the models read and write; ids work too. */
export const taskRef = z.string().min(1).describe('A task key such as CLW-3 (an id also works)');

/**
 * The first `length` UTF-16 units of `text`, one fewer when the cut would split a character such as an emoji in two: a lone half is not valid text, and
 * a strict JSON reader on the agent's side refuses the whole tool result over it.
 */
export function cut(text: string, length: number): string {
    const last = text.charCodeAt(length - 1);

    return text.slice(0, last >= 0xd800 && last <= 0xdbff ? length - 1 : length);
}

export const clip = (text: string, limit: number) => (text.length > limit ? `${cut(text, limit - 1)}…` : text);
