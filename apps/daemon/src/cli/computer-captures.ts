import { lstat, mkdtemp, readdir, readFile, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

const PREFIX = 'clowdy-capture-';
const MARKER = 'clowdy computer capture v1';
const TTL = 30 * 60 * 1000;

/** Remove only our expired, private, regular-file captures; never follow links. */
export async function pruneComputerCaptures(root = tmpdir(), now = Date.now()): Promise<void> {
    const entries = await readdir(root, { withFileTypes: true });
    await Promise.all(
        entries
            .filter(entry => entry.isDirectory() && entry.name.startsWith(PREFIX))
            .map(async entry => {
                const directory = join(root, entry.name);
                try {
                    const info = await lstat(directory);
                    if (!info.isDirectory() || (typeof process.getuid === 'function' && info.uid !== process.getuid()))
                        return;
                    const files = await readdir(directory);
                    if (
                        !files.includes('marker') ||
                        files.some(name => !['marker', 'capture.png', 'capture.jpg'].includes(name))
                    )
                        return;
                    const marker = await lstat(join(directory, 'marker'));
                    if (
                        !marker.isFile() ||
                        now - marker.mtimeMs < TTL ||
                        (await readFile(join(directory, 'marker'), 'utf8')) !== MARKER
                    )
                        return;
                    for (const name of files) {
                        const file = join(directory, name);
                        if (!(await lstat(file)).isFile()) return;
                    }
                    for (const name of files) await unlink(join(directory, name));
                    await rmdir(directory);
                } catch {
                    /* Another process may have removed or changed it. */
                }
            })
    );
}

export async function saveComputerCapture(
    image: { mimeType: 'image/png' | 'image/jpeg'; data: string },
    root = tmpdir()
): Promise<string> {
    const directory = await mkdtemp(join(root, PREFIX));
    const file = join(directory, image.mimeType === 'image/png' ? 'capture.png' : 'capture.jpg');
    await writeFile(join(directory, 'marker'), MARKER, { mode: 0o600, flag: 'wx' });
    await writeFile(file, Buffer.from(image.data, 'base64'), { mode: 0o600, flag: 'wx' });
    return file;
}

/** Remove a capture named explicitly by the agent, without following symbolic links. */
export async function discardComputerCapture(file: string, root = tmpdir()): Promise<void> {
    const absolute = resolve(file);
    const directory = dirname(absolute);
    if (
        dirname(directory) !== resolve(root) ||
        !basename(directory).startsWith(PREFIX) ||
        !['capture.png', 'capture.jpg'].includes(basename(absolute))
    )
        throw new Error('Not a computer capture path');
    const info = await lstat(directory);
    if (!info.isDirectory() || (typeof process.getuid === 'function' && info.uid !== process.getuid()))
        throw new Error('Not a private computer capture');
    const names = await readdir(directory);
    if (
        !names.includes('marker') ||
        !names.includes(basename(absolute)) ||
        names.some(name => !['marker', 'capture.png', 'capture.jpg'].includes(name))
    )
        throw new Error('Not a computer capture');
    for (const name of names)
        if (!(await lstat(join(directory, name))).isFile()) throw new Error('Not a regular capture file');
    if ((await readFile(join(directory, 'marker'), 'utf8')) !== MARKER) throw new Error('Not a computer capture');
    for (const name of names) await unlink(join(directory, name));
    await rmdir(directory);
}
