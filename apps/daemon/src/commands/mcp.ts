import { requireProject } from '../domain/projects';

import type { Handlers } from './context';

export const mcpHandlers: Pick<Handlers, 'mcp.upsert' | 'mcp.setEnabled' | 'mcp.remove'> = {
    'mcp.upsert': ({ store, mcp }, { projectId, server }) => {
        if (projectId !== undefined) requireProject(store, projectId);
        return { server: mcp.upsert(projectId, server) };
    },

    'mcp.setEnabled': ({ store, mcp }, { id, projectId, enabled }) => {
        if (projectId !== undefined) requireProject(store, projectId);
        mcp.setEnabled(id, projectId, enabled);
        return { id, enabled };
    },

    'mcp.remove': ({ store, mcp }, { id, projectId }) => {
        if (projectId !== undefined) requireProject(store, projectId);
        mcp.remove(id, projectId);
        return { id };
    },
};
