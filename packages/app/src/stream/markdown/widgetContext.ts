import { createContext } from 'react';

export const WIDGET_LANGUAGE = 'clowdy-ui';
export const WIDGET_FENCE = new RegExp(`(?:^|[^\`~])(?:\`{3,}|~{3,})[ \\t]*${WIDGET_LANGUAGE}(?:\\s|$)`);

/** Only assistant answers supply a value. Other Markdown surfaces show widget fences as source. */
export const WidgetStreamingContext = createContext<boolean | null>(null);
