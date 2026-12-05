import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { $ } from 'bun';

import type { RuntimeTarget } from './bun-runtime';

const root = path.resolve(import.meta.dir, '..');
const source = path.join(root, 'native/computer-use');
const cursorSource = path.resolve(root, '../../packages/icons/src/cursors/computer-use..svg');

/** Embed the synced cursor in the helper so its standalone overlay needs no resource path. */
async function embedCursor(): Promise<void> {
    const encoded = (await readFile(cursorSource)).toString('base64');
    const output = path.join(source, 'Sources/CursorAsset.generated.swift');
    const contents = `// Generated from packages/icons/src/cursors/computer-use..svg by native-computer.ts\nimport Foundation\n\nenum ClowdyCursorAsset {\n    static let data = Data(base64Encoded: "${encoded}")!\n}\n`;
    const current = await readFile(output, 'utf8').catch(() => '');
    if (current !== contents) await writeFile(output, contents);
}

/** Build the macOS helper outside the installed app. */
export async function buildNativeComputer(targets: readonly RuntimeTarget[]): Promise<void> {
    const macTargets = targets.filter(target => target.startsWith('darwin-'));
    if (!macTargets.length) return;
    if (process.platform !== 'darwin') throw new Error('Building the macOS computer helper requires macOS and Xcode');
    await embedCursor();
    for (const target of macTargets) {
        const arch = target === 'darwin-arm64' ? 'arm64' : 'x86_64';
        const scratch = path.join(root, 'runtime', target, 'computer-build');
        const output = path.join(root, 'runtime', target, 'computer-use');
        await mkdir(path.dirname(output), { recursive: true });
        await $`swift build --package-path ${source} --scratch-path ${scratch} -c release --arch ${arch}`;
        const bin = (
            await $`swift build --package-path ${source} --scratch-path ${scratch} -c release --arch ${arch} --show-bin-path`.text()
        ).trim();
        await cp(path.join(bin, 'munim-computer-use'), output);
    }
}
