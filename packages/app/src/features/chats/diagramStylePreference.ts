import { makeAutoObservable } from 'mobx';
import { createContext } from 'react';

import { followPreferences } from '../../stores/followedPreferences';
import { browserStorage, readStored, writeStored } from '../../stores/storage';

const KEY = 'clowdy:chat-diagram-style';
type DiagramStyle = 'classic' | 'handDrawn';

export const ChatDiagramStyleContext = createContext<DiagramStyle | undefined>(undefined);

function readStyle(): DiagramStyle {
    return readStored(browserStorage(), KEY) === 'handDrawn' ? 'handDrawn' : 'classic';
}

export const diagramStylePreference = makeAutoObservable({
    style: readStyle(),
    reload() {
        this.style = readStyle();
    },
    setStyle(style: DiagramStyle) {
        this.style = style;
        writeStored(browserStorage(), KEY, style);
    },
});

followPreferences([KEY], () => diagramStylePreference.reload());
