import './styles';
import './windowChrome';

import { installLongPressContextMenu } from '@clowdy/components/Popover';
import { mount } from '@clowdy/lib/react';

import { App } from './App';
import { initLocale } from './locale';
import { startComposerRing } from './stream/composerRing';
import { initTheme } from './theme';

initTheme();
startComposerRing();
// A touch held still opens the context menu of what is under it, for every menu that opens on a right-click.
installLongPressContextMenu();
void initLocale().then(() => mount(App, '#root'));
