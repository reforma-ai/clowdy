import { isRecord } from '../toolView';

export function workflowAffiliation(entry: Record<string, unknown>): string | undefined {
    let workflow: string | undefined;
    if (entry.workflow !== undefined) {
        if (
            !isRecord(entry.workflow) ||
            typeof entry.workflow.runId !== 'string' ||
            typeof entry.workflow.call !== 'number'
        )
            throw new Error('Result needs the shell display');
        workflow = `Workflow: ${entry.workflow.runId}, call ${entry.workflow.call}`;
    }
    return workflow;
}
