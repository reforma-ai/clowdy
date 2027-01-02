import { createContext, use } from 'react';

import type { AutomationListItem } from '@clowdy/protocol';
import type { AutomationsStore } from './AutomationsStore';
import type { AutomationsPlace } from './place';

export interface AutomationsContextValue {
    store: AutomationsStore;
    /** Shows another page of the section. Asks first when something on this one is not saved. */
    go: (place: AutomationsPlace) => void;
    /** Shows this page again, for a person who left it some other way and wants to keep what they did. */
    comeBack: () => void;
    /** Opens the chat that changes an automation beside its graph, or a new one with the automation named in it. */
    openChat: (automation: Pick<AutomationListItem, 'id' | 'name'>) => void;
    /** That chat is beside the page now. */
    isChatOpen: boolean;
    /** Opens an ordinary new chat that begins with a request for a new automation. */
    describeInChat: () => void;
    /** Leaves for the page of a task. Absent for a person without a device, who has no side panel to show it in. */
    openTask?: (taskId: string) => void;
}

export const AutomationsContext = createContext<AutomationsContextValue | null>(null);

export function useAutomations(): AutomationsContextValue {
    const value = use(AutomationsContext);
    if (!value) throw new Error('useAutomations must be used within AutomationsScreen');
    return value;
}
