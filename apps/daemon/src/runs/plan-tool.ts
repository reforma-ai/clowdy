import { z } from 'zod';

import { normalizeWorkPlan } from '../engine/acp/work-plan';
import { defineTool } from './tool-kit';

import type { Run } from '@clowdy/protocol';
import type { ToolDefinition } from '../engine/types';
import type { ToolDeps } from './tool-kit';

export const PLAN_UPDATE = 'plan_update';

const workPlanStepSchema = z.object({
    id: z.string().trim().min(1).optional().describe('Optional stable step id'),
    title: z.string().trim().min(1).describe('Short imperative step title'),
    activeTitle: z
        .string()
        .trim()
        .min(1)
        .optional()
        .describe('Optional present-continuous wording shown while this step is in_progress'),
    status: z.enum(['pending', 'in_progress', 'completed', 'cancelled']).describe('Current step status'),
    priority: z.enum(['high', 'medium', 'low']).optional().describe('Optional relative importance'),
    description: z.string().trim().min(1).optional().describe('Optional short detail for this step'),
});

const planUpdateSchema = z.object({
    explanation: z
        .string()
        .trim()
        .min(1)
        .optional()
        .describe('Optional brief note explaining the current plan or update'),
    steps: z
        .array(workPlanStepSchema)
        .describe('Complete ordered list of checklist steps (replaces the prior checklist; pass [] to clear)'),
});

/** Lets any agent update the live Work Progress checklist above the composer. */
export function planUpdateTool({ runs }: Pick<ToolDeps, 'runs'>, run: Run): ToolDefinition {
    return defineTool(
        PLAN_UPDATE,
        'Updates the live Work progress checklist shown to the user above the composer (the current chat’s execution order, separate from durable Clowdy Tasks). Main orchestrator or thread only (never call from a sub-agent). Start one for 3+ meaningful steps or staged orchestration, even when Tasks exist. Give substantial phases their own steps and fold routine commands, such as creating a commit, into the step they complete. Skip the checklist for quick work. Update statuses as you go and send the complete ordered list on each change, or [] to clear.',
        planUpdateSchema,
        input => {
            const currentId = input.steps.length === 0 ? runs.require(run.id).workPlan?.id : undefined;
            const plan = normalizeWorkPlan(input.steps, { id: currentId, explanation: input.explanation });
            runs.setWorkPlan(run.id, plan);
            return plan.steps.length > 0 ? `Checklist updated (${plan.steps.length} steps)` : 'Checklist cleared';
        },
        { cli: {} }
    );
}
