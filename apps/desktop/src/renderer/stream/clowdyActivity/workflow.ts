import * as m from '@clowdy/i18n/messages';

import { formatList } from './lists';
import { detailedResult, requestFlags } from './shared';

import type { FormatContext } from './shared';
import type { ClowdyActivity } from './types';

export function formatWorkflow(context: FormatContext): ClowdyActivity | undefined {
    const { operation, args, value } = context;
    const workflowArgs = args.filter(arg => arg !== '--json');
    const workflowName =
        workflowArgs.length === 2 && workflowArgs[0] === '--name'
            ? workflowArgs[1]
            : workflowArgs.length === 1 && workflowArgs[0].startsWith('--name=')
              ? workflowArgs[0].slice('--name='.length)
              : undefined;
    if (
        operation === 'run' &&
        workflowName &&
        workflowName.length <= 80 &&
        !/[\r\n]/.test(workflowName) &&
        typeof value.runId === 'string' &&
        /^wfr_[A-Za-z0-9]+$/.test(value.runId) &&
        (value.state === 'queued' || value.state === 'running')
    )
        return {
            before:
                value.state === 'queued' ? m.desktop_activity_workflow_queued() : m.desktop_activity_workflow_started(),
            after: `${workflowName} (${value.runId})`,
            ...(typeof value.note === 'string' && value.note.length > 0 && { details: value.note }),
        };
    if (
        operation === 'stop' &&
        value.changed === true &&
        value.state === 'cancelled' &&
        typeof value.runId === 'string' &&
        workflowArgs.length === 1 &&
        value.runId === workflowArgs[0] &&
        (value.message === undefined || value.message === 'The run was cancelled')
    )
        return { before: m.desktop_activity_workflow_stopped(), after: value.runId };
    const request = ['run', 'validate'].includes(operation) ? requestFlags(args) : '';
    if (request === undefined) return undefined;
    const result = detailedResult(value, request);
    if (operation === 'validate' && typeof value.ok === 'boolean' && Array.isArray(value.errors))
        return result(
            value.ok ? m.desktop_activity_workflow_validated() : m.desktop_activity_workflow_validation_failed()
        );
    if (operation === 'run' && typeof value.runId === 'string' && ['queued', 'running'].includes(String(value.state)))
        return result(
            value.state === 'queued' ? m.desktop_activity_workflow_queued() : m.desktop_activity_workflow_started(),
            value.runId
        );
    if (operation === 'stop' && typeof value.changed === 'boolean' && typeof value.runId === 'string')
        return result(
            value.changed ? m.desktop_activity_workflow_stopped() : m.desktop_activity_workflow_not_stopped(),
            value.runId
        );
    if (operation === 'status' && typeof value.runId === 'string' && typeof value.state === 'string')
        return result(m.desktop_activity_workflow_status_read(), value.runId);
    if (
        operation === 'history' &&
        typeof value.runId === 'string' &&
        (Array.isArray(value.calls) || typeof value.index === 'number')
    )
        return result(m.desktop_activity_workflow_history_read(), value.runId);
    if (operation === 'list' && Array.isArray(value.runs)) return formatList(context, 'runs');
    return undefined;
}
