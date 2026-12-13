import { contextBridge, ipcRenderer } from 'electron';

import { ANNOTATION_SURFACE, type AnnotationSurfaceChildBridge } from '../shared/annotationSurface';
import { IPC_CHANNELS } from '../shared/bridge';

const bridge: AnnotationSurfaceChildBridge = {
    ready: () => ipcRenderer.invoke(ANNOTATION_SURFACE.ready),
    onState: listener => {
        const handler = (_event: unknown, state: Parameters<typeof listener>[0]) => listener(state);
        ipcRenderer.on(ANNOTATION_SURFACE.state, handler);
        return () => void ipcRenderer.removeListener(ANNOTATION_SURFACE.state, handler);
    },
    action: (id, action) => ipcRenderer.send(ANNOTATION_SURFACE.action, id, action),
};
contextBridge.exposeInMainWorld('annotationSurface', bridge);

contextBridge.exposeInMainWorld('desktop', {
    getLocale: () => ipcRenderer.invoke(IPC_CHANNELS.getLocale),
    onLocaleChange: (listener: (snapshot: unknown) => void) => {
        const handler = (_event: unknown, snapshot: unknown) => listener(snapshot);
        ipcRenderer.on(IPC_CHANNELS.localeChanged, handler);
        return () => void ipcRenderer.removeListener(IPC_CHANNELS.localeChanged, handler);
    },
});
