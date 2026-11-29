/**
 * A ustar archive (POSIX.1-1988) of folders and regular files with their modes, so `bin/clowdy-server` and the Bun inside the Linux server package
 * stay executable. The system `tar` is not used: bsdtar on a Mac and GNU tar on Linux write different headers, and bsdtar adds extended
 * attributes that GNU tar warns about. The same files give the same archive: owner 0, time 0, entries in path order.
 */
const BLOCK = 512;

export interface TarFile {
    /** `/`-separated, relative. */
    path: string;
    data: Uint8Array;
    /** The permission bits, `0o755` for what runs and `0o644` for the rest. */
    mode: number;
}

const encoder = new TextEncoder();

function writeString(header: Uint8Array, offset: number, length: number, value: string): void {
    const bytes = encoder.encode(value);

    if (bytes.length > length) throw new Error(`"${value}" does not fit a tar header field of ${length} bytes`);

    header.set(bytes, offset);
}

function writeOctal(header: Uint8Array, offset: number, length: number, value: number): void {
    writeString(header, offset, length, `${value.toString(8).padStart(length - 1, '0')}\0`);
}

/** ustar splits a path longer than 100 bytes at a `/` into a prefix of up to 155 bytes and a name of up to 100. */
function splitPath(file: string): { name: string; prefix: string } {
    if (encoder.encode(file).length <= 100) return { name: file, prefix: '' };

    for (let cut = file.indexOf('/'); cut !== -1; cut = file.indexOf('/', cut + 1)) {
        const prefix = file.slice(0, cut);
        const name = file.slice(cut + 1);

        if (encoder.encode(prefix).length <= 155 && encoder.encode(name).length <= 100) return { name, prefix };
    }

    throw new Error(`${file} is too long for a ustar archive`);
}

function header(path: string, size: number, mode: number, directory: boolean): Uint8Array {
    const block = new Uint8Array(BLOCK);
    const { name, prefix } = splitPath(directory ? `${path}/` : path);

    writeString(block, 0, 100, name);
    writeOctal(block, 100, 8, mode);
    writeOctal(block, 108, 8, 0);
    writeOctal(block, 116, 8, 0);
    writeOctal(block, 124, 12, size);
    writeOctal(block, 136, 12, 0);
    block[156] = (directory ? '5' : '0').charCodeAt(0);
    writeString(block, 257, 6, 'ustar\0');
    writeString(block, 263, 2, '00');
    writeString(block, 345, 155, prefix);
    // The checksum is computed with its own field as spaces.
    block.fill(0x20, 148, 156);

    let sum = 0;

    for (const byte of block) sum += byte;

    writeString(block, 148, 8, `${sum.toString(8).padStart(6, '0')}\0 `);

    return block;
}

/** The folders a path passes through, outermost first: `a/b/c` is `a` and `a/b`. */
function parents(file: string): string[] {
    const parts = file.split('/').slice(0, -1);

    return parts.map((_, index) => parts.slice(0, index + 1).join('/'));
}

/** The archive of `files`, each below its folder entries, in path order. */
export function writeTar(files: readonly TarFile[]): Uint8Array {
    const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const folders = [...new Set(sorted.flatMap(file => parents(file.path)))].sort();
    const parts: Uint8Array[] = [];
    let length = 0;

    const push = (part: Uint8Array) => {
        parts.push(part);
        length += part.length;
    };

    for (const folder of folders) push(header(folder, 0, 0o755, true));

    for (const file of sorted) {
        push(header(file.path, file.data.length, file.mode, false));
        push(file.data);

        const padding = (BLOCK - (file.data.length % BLOCK)) % BLOCK;

        if (padding > 0) push(new Uint8Array(padding));
    }

    // Two empty blocks end the archive.
    push(new Uint8Array(BLOCK * 2));

    const out = new Uint8Array(length);
    let offset = 0;

    for (const part of parts) {
        out.set(part, offset);
        offset += part.length;
    }

    return out;
}
