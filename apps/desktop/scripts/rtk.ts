import { access, chmod, copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import type { RuntimeTarget } from './bun-runtime';

/** The Apache-2.0 edition contains the command filters and hook adapters. */
export const RTK_VERSION = '1.3.0';
export const RTK_VERSION_FILE = 'RTK_VERSION';

const windows = {
    file: 'rtk-oss-x86_64-pc-windows-msvc.zip',
    sha256: 'dafffdafcaf7213a5ce125e5d1ffe17207ce93bbb7b69214199b0bef11dc1341',
};

export const RTK_ARCHIVES: Record<RuntimeTarget, { file: string; sha256: string }> = {
    'darwin-arm64': {
        file: 'rtk-oss-aarch64-apple-darwin.tar.gz',
        sha256: 'a6c8188d84e0f412418748febb2fe9ae819bf79974d7822384b072a7f9de10fc',
    },
    'darwin-x64': {
        file: 'rtk-oss-x86_64-apple-darwin.tar.gz',
        sha256: 'ba587b28643cdb883985b9546a8c919ca115f443c18d423549276f3211ae9fcb',
    },
    'win32-x64': windows,
    'win32-arm64': windows,
    'linux-x64': {
        file: 'rtk-oss-x86_64-unknown-linux-musl.tar.gz',
        sha256: 'e24a74d05cc66fe7e4eaa31421198314bbb68ad434570141808c58ee2bf4035a',
    },
    'linux-arm64': {
        file: 'rtk-oss-aarch64-unknown-linux-musl.tar.gz',
        sha256: '432098dc93120f5645c6e69c7b2b5bbd50f754fd0139fcac4faa35dcdd71b68e',
    },
};

export function rtkExecutable(target: RuntimeTarget): string {
    return target.startsWith('win32') ? 'rtk.exe' : 'rtk';
}

export function rtkUrl(target: RuntimeTarget): string {
    return `https://github.com/rtk-ai/rtk/releases/download/v${RTK_VERSION}/${RTK_ARCHIVES[target].file}`;
}

export async function rtkLaidOut(out: string, target: RuntimeTarget): Promise<boolean> {
    const version = await readFile(path.join(out, RTK_VERSION_FILE), 'utf8').catch(() => undefined);
    if (version?.trim() !== RTK_VERSION) return false;
    return Promise.all([
        access(path.join(out, 'rtk-bin', rtkExecutable(target))),
        access(path.join(out, 'rtk-LICENSE')),
    ]).then(
        () => true,
        () => false
    );
}

export async function layoutRtk(unpacked: string, out: string, target: RuntimeTarget): Promise<void> {
    const exe = rtkExecutable(target);
    await mkdir(path.join(out, 'rtk-bin'), { recursive: true });
    // A failed replacement must not leave a current marker beside a partial executable.
    await rm(path.join(out, RTK_VERSION_FILE), { force: true });
    await copyFile(path.join(unpacked, exe), path.join(out, 'rtk-bin', exe));
    await chmod(path.join(out, 'rtk-bin', exe), 0o755);
    await copyFile(path.join(unpacked, 'LICENSE'), path.join(out, 'rtk-LICENSE'));
    await writeFile(path.join(out, RTK_VERSION_FILE), `${RTK_VERSION}\n`);
}
