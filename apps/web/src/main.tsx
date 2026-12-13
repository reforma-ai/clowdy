import '@clowdy/styles';
import 'virtual:uno.css';
import './base.css';

import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

import { App } from './App';
import { initLocale } from './locale';
import { watchAppearance } from './profileSettings/appearance';

watchAppearance();
initLocale();

const root = document.getElementById('root');

if (root) {
    createRoot(root).render(
        <StrictMode>
            <App />
        </StrictMode>
    );
}
