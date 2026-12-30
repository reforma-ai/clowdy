import { getMobilePlatformHooks } from './mobileHooks';

/** Hands a file to the person: the save or share sheet of a mobile shell, else a download of the browser. */
export async function saveFile(name: string, blob: Blob): Promise<void> {
    const { saveOrShareFile } = getMobilePlatformHooks();
    if (saveOrShareFile) {
        const bytes = new Uint8Array(await blob.arrayBuffer());
        await saveOrShareFile({ name, mediaType: blob.type || 'application/octet-stream', bytes });
        return;
    }

    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}
