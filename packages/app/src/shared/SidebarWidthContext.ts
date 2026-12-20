import { createContext } from 'react';

/** Reports the chosen width of the chat list to the enclosing window layout. */
export const SidebarWidthContext = createContext<((width: number) => void) | null>(null);
