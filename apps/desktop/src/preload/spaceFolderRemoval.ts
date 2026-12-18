import { contextBridge, ipcRenderer } from 'electron';

import { SPACE_FOLDER_REMOVAL_DIALOG as channels } from '../shared/spaceFolders';

contextBridge.exposeInMainWorld('spaceFolderRemoval', {
    load: () => ipcRenderer.invoke(channels.load),
    resize: (height: number) => ipcRenderer.invoke(channels.resize, height),
    apply: async (trash: boolean) => {
        try {
            return await ipcRenderer.invoke(channels.apply, trash);
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            throw new Error(message.replace(/^Error invoking remote method '[^']*': (?:Error: )?/, ''));
        }
    },
    close: () => ipcRenderer.invoke(channels.close),
});
