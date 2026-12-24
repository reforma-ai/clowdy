import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

export async function readReleaseChannel(file: string): Promise<'stable' | 'dev'> {
    try {
        return JSON.parse(await readFile(file, 'utf8')).channel === 'dev' ? 'dev' : 'stable';
    } catch {
        return 'stable';
    }
}

export async function writeReleaseChannel(file: string, channel: 'stable' | 'dev'): Promise<void> {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(`${file}.tmp`, JSON.stringify({ channel }));
    await rename(`${file}.tmp`, file);
}
