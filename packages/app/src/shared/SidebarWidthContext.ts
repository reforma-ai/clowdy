import { createContext } from 'react';

/** Reports the chosen width of the chat list to the enclosing window layout. */
export const SidebarWidthContext = createContext<((width: number) => void) | null>(null);

/** The wide shell's temporary drawer, independent of remembered desktop widths. */
export const SidebarOverlayContext = createContext<{
    narrow: boolean;
    open: boolean;
    close: () => void;
} | null>(null);
