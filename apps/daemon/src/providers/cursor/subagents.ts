import type { V1SubagentAdapter, V1SubagentNotice } from '../../engine/acp/v1-subagents';

const record = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

/** Cursor's ACP v1 extension, observed on CLI 2026.12.02-5c6ebdc. */
export const cursorSubagents: V1SubagentAdapter = {
    decode(value) {
        if (!record(value) || typeof value.subagentSessionId !== 'string' || !value.subagentSessionId) return undefined;
        const meta = record(value._meta) && record(value._meta.cursor) ? value._meta.cursor : undefined;
        const toolCallId = typeof meta?.toolCallId === 'string' && meta.toolCallId ? meta.toolCallId : undefined;
        if (value.sessionUpdate === 'subagent_spawned') {
            return {
                id: value.subagentSessionId,
                state: 'running',
                toolCallId,
                ...(typeof value.name === 'string' && { name: value.name }),
                ...(typeof value.task === 'string' && { task: value.task }),
            };
        }
        if (value.sessionUpdate !== 'subagent_state_update') return undefined;
        const states: Record<string, V1SubagentNotice['state']> = {
            completed: 'done',
            failed: 'error',
            cancelled: 'cancelled',
            disconnected: 'cancelled',
        };
        const state =
            typeof value.state === 'string' && Object.hasOwn(states, value.state) ? states[value.state] : undefined;
        return state ? { id: value.subagentSessionId, state, toolCallId } : undefined;
    },
};
