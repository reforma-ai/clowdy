import { type ComponentType, createContext, use } from 'react';

import { SidebarLayout, type SidebarLayoutProps } from './SidebarLayout';

/** How the shell lays out a screen with a column on the left: two columns with an edge to drag, unless the shell has its own way (a phone's puts the column in a view of its own). */
export const ScreenLayoutContext = createContext<ComponentType<SidebarLayoutProps>>(SidebarLayout);

/** A screen with a column on the left, laid out as the shell around it does. */
export function ScreenLayout(props: SidebarLayoutProps) {
    const Layout = use(ScreenLayoutContext);

    return <Layout {...props} />;
}
