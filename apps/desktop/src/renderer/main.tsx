import '@clowdy/app/styles';
import '@clowdy/app/windowChrome';

import { App } from '@clowdy/app/App';
import { initLocale } from '@clowdy/app/locale';
import { createDesktopRoot } from '@clowdy/app/root';
import { startComposerRing } from '@clowdy/app/stream/composerRing';
import { initTheme } from '@clowdy/app/theme';
import { installLongPressContextMenu } from '@clowdy/components/Popover';
import { mount } from '@clowdy/lib/react';
import { watchScreenKeyboard } from '@clowdy/lib/screenKeyboard';

initTheme();
startComposerRing();
// A touch held still opens the context menu of what is under it, for every menu that opens on a right-click.
installLongPressContextMenu();
watchScreenKeyboard();

let disposed = false;
let disposeRoot: (() => void) | undefined;

void initLocale().then(async () => {
    if (disposed) return;

    const { root, dispose } = await createDesktopRoot();

    if (disposed) {
        dispose();
        return;
    }

    disposeRoot = dispose;
    mount(() => <App root={root} />, '#root');
});

import.meta.hot?.dispose(() => {
    disposed = true;
    disposeRoot?.();
});
