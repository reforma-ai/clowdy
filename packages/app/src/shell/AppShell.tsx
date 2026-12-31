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
    const infoFitsBesideChat = useMediaQuery('(min-width: 720px)');
    const compact = compactScreen || wideTouch;
    const mobileInfoBesideChat = wideTouch && infoFitsBesideChat;

    useLayoutEffect(() => ui.setCompact(compact, mobileInfoBesideChat), [ui, compact, mobileInfoBesideChat]);

    return compact ? <MobileShell wideTouch={wideTouch} /> : <Shell />;
});
