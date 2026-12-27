import { useCompactScreen } from '@clowdy/lib/compactScreen';
import { observer } from 'mobx-react-lite';
import { useLayoutEffect } from 'react';

import { useRootStore } from '../stores';
import { MobileShell } from './mobile/MobileShell';
import { Shell } from './Shell';

/** The shell for the screen the window is on: columns side by side, or on a phone one view at a time. Both are made of the same screens. */
export const AppShell = observer(function AppShell() {
    const { ui } = useRootStore();
    const compact = useCompactScreen();

    useLayoutEffect(() => ui.setCompact(compact), [ui, compact]);

    return ui.compact ? <MobileShell /> : <Shell />;
});
