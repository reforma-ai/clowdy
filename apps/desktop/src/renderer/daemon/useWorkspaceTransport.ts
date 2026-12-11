import { useChatWorkspace } from '../features/sidePanel/workspaceTarget';
import { useOptionalRootStore } from '../stores/hooks';
import { selectedWorkspaceTransport } from './selectedWorkspaceTransport';

import type { ChatWorkspaceScope } from '../features/sidePanel/workspaceTarget';
import type { Transport } from './transport';

const unavailable = new Proxy({} as Transport, {
    get: () => () => {
        throw new Error('Workspace unavailable');
    },
});

/** Undefined workspace context is native; explicit unavailable context never falls back */
export function useWorkspaceTransport(override?: ChatWorkspaceScope): Transport {
    const context = useChatWorkspace();
    const root = useOptionalRootStore();
    const scope = override ?? context;
    if (scope === null) return unavailable;
    if (scope) return selectedWorkspaceTransport(scope);
    if (!root) throw new Error('Workspace transport needs a workspace or root provider');
    return root.transport;
}
