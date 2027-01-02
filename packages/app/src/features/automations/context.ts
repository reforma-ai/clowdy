import { createContext, use } from 'react';

import type { AutomationsStore } from './AutomationsStore';
import type { AutomationsPlace } from './place';

export interface AutomationsContextValue {
    store: AutomationsStore;
    /** Shows another page of the section. Asks first when something on this one is not saved. */
    go: (place: AutomationsPlace) => void;
    /** Shows this page again, for a person who left it some other way and wants to keep what they did. */
    comeBack: () => void;
}

export const AutomationsContext = createContext<AutomationsContextValue | null>(null);

export function useAutomations(): AutomationsContextValue {
    const value = use(AutomationsContext);
    if (!value) throw new Error('useAutomations must be used within AutomationsScreen');
    return value;
}
