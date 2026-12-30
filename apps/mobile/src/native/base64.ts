/** Bounded chunks avoid spreading large attachments into the JS argument stack. */
export function bytesToBase64(bytes: Uint8Array): string {
    const chunks: string[] = [];
    for (let offset = 0; offset < bytes.length; offset += 0x8000) {
        let chunk = '';
        const end = Math.min(offset + 0x8000, bytes.length);
        for (let i = offset; i < end; i++) chunk += String.fromCharCode(bytes[i]);
        chunks.push(chunk);
    }
    return btoa(chunks.join(''));
}

export function base64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
}
