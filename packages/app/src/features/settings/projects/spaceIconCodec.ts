const DATA_URL_RE = /^data:([^;,]+);base64,([A-Za-z0-9+/]+={0,2})$/;

export function dataUrlToBinary(dataUrl: string): { bytes: ArrayBuffer; mediaType: string } | null {
    const match = DATA_URL_RE.exec(dataUrl);
    if (!match) return null;
    try {
        const raw = atob(match[2]!);
        const view = new Uint8Array(raw.length);
        for (let i = 0; i < raw.length; i++) view[i] = raw.charCodeAt(i);
        return { bytes: view.buffer, mediaType: match[1]!.trim().toLowerCase() };
    } catch {
        return null;
    }
}

export async function blobToBinary(blob: Blob): Promise<{ bytes: ArrayBuffer; mediaType: string }> {
    return {
        bytes: await blob.arrayBuffer(),
        mediaType: blob.type || 'image/png',
    };
}
