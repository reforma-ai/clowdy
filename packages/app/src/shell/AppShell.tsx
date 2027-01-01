import { useCompactScreen } from '@clowdy/lib/compactScreen';
import { useMediaQuery } from '@clowdy/lib/hooks';
import { observer } from 'mobx-react-lite';
import { useLayoutEffect } from 'react';

import { useRootStore } from '../stores';
import { MobileShell } from './mobile/MobileShell';
import { Shell } from './Shell';

/** The shell for the screen the window is on: columns side by side, or on a phone one view at a time. Both are made of the same screens. */
export const AppShell = observer(function AppShell() {
    const { ui } = useRootStore();
    const compactScreen = useCompactScreen();
    const wideTouch = useMediaQuery('(pointer: coarse) and (min-width: 640px) and (max-width: 1023px)');
    const compact = compactScreen || wideTouch;

    useLayoutEffect(() => ui.setCompact(compact, compactScreen), [ui, compact, compactScreen]);

    return compact ? <MobileShell wideTouch={wideTouch} /> : <Shell />;
});
