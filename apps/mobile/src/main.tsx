import '@clowdy/app/styles';
import './base.css';

import { initLocale } from '@clowdy/app/locale';
import { startComposerRing } from '@clowdy/app/stream/composerRing';
import { initTheme } from '@clowdy/app/theme';
import { installLongPressContextMenu } from '@clowdy/components/Popover';
import { watchScreenKeyboard } from '@clowdy/lib/screenKeyboard';
import { createRoot } from 'react-dom/client';

import { App } from './App';
import { installPlatformBridge } from './native/platformBridge';

initTheme();
startComposerRing();
installLongPressContextMenu();
watchScreenKeyboard();
const stopPlatform = installPlatformBridge();

const element = document.getElementById('root');
void initLocale().then(() => {
    if (element) createRoot(element).render(<App />);
});
if (import.meta.hot) import.meta.hot.dispose(stopPlatform);
