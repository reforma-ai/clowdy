import '@clowdy/app/styles';
import './base.css';

import { initLocale } from '@clowdy/app/locale';
import { startComposerRing } from '@clowdy/app/stream/composerRing';
import { initTheme } from '@clowdy/app/theme';
import { installLongPressContextMenu } from '@clowdy/components/Popover';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

import { App } from './App';

initTheme();
startComposerRing();
installLongPressContextMenu();

const root = document.getElementById('root');

void initLocale().then(() => {
    if (!root) return;
    createRoot(root).render(
        <StrictMode>
            <App />
        </StrictMode>
    );
});
