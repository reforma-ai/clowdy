import { contextBridge, ipcRenderer } from 'electron';

import { ANNOTATION_SURFACE, type AnnotationSurfaceChildBridge } from '../shared/annotationSurface';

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
