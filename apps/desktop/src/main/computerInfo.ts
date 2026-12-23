import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { cpus, release, totalmem } from 'node:os';
import { promisify } from 'node:util';
import { friendlyDeviceName } from '@clowdy/lib/string';
import { parseOsReleaseDistro } from '@clowdy/protocol';

import type { ComputerInfo } from '../shared/bridge';

export { friendlyDeviceName };

const execFileAsync = promisify(execFile);
const COMMAND_TIMEOUT_MS = 2_000;
const SYSTEM_VERSION_PLIST = '/System/Library/CoreServices/SystemVersion.plist';

let cached: Promise<ComputerInfo> | undefined;

/** Formats physical memory bytes cleanly (e.g., `32 GB`). */
export function formatMemory(bytes: number): string | undefined {
    if (!Number.isFinite(bytes) || bytes <= 0) return undefined;
    const gb = bytes / 1024 ** 3;
    if (gb >= 1) return `${Math.round(gb)} GB`;
    const mb = bytes / 1024 ** 2;
    return mb >= 1 ? `${Math.round(mb)} MB` : undefined;
}

/** Extracts `"product-name"` and `"product-soc-name"` from `ioreg -rn product -p IODeviceTree`. */
export function parseMacIoregProduct(output: string): { model?: string; chip?: string } {
    const model = /"product-name"\s*=\s*<"([^"]+)">/.exec(output)?.[1]?.trim();
    const chip = /"product-soc-name"\s*=\s*<"([^"]+)">/.exec(output)?.[1]?.trim();
    return {
        ...(model && { model }),
        ...(chip && { chip }),
    };
}

/** Reads `ProductName` and version from macOS `SystemVersion.plist`. */
export function parseSystemVersionPlist(xml: string): string | undefined {
    const readKey = (key: string) => new RegExp(`<key>${key}</key>\\s*<string>([^<]+)</string>`).exec(xml)?.[1]?.trim();
    const name = readKey('ProductName') ?? 'macOS';
    const version = readKey('ProductUserVisibleVersion') ?? readKey('ProductVersion');
    return version ? `${name} ${version}` : name;
}

/** Parses `PRETTY_NAME` from Linux `/etc/os-release`. */
export function parseOsReleasePrettyName(content: string): string | undefined {
    const line = content.split('\n').find(entry => entry.startsWith('PRETTY_NAME='));
    if (!line) return undefined;
    const raw = line.slice('PRETTY_NAME='.length).trim();
    const unquoted =
        (raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))
            ? raw.slice(1, -1)
            : raw;
    return unquoted.trim() || undefined;
}

function cleanCpuModel(raw: string | undefined): string | undefined {
    if (!raw) return undefined;
    const cleaned = raw
        .replace(/\((?:R|TM)\)/gi, '')
        .replace(/\s+/g, ' ')
        .trim();
    return cleaned || undefined;
}

async function runText(command: string, args: string[]): Promise<string | undefined> {
    try {
        const { stdout } = await execFileAsync(command, args, {
            encoding: 'utf8',
            timeout: COMMAND_TIMEOUT_MS,
            windowsHide: true,
        });
        const trimmed = stdout.trim();
        return trimmed || undefined;
    } catch {
        return undefined;
    }
}

async function readDarwinInfo(): Promise<ComputerInfo> {
    const memory = formatMemory(totalmem());
    const [ioregOutput, plistXml, hwModel, cpuBrand, swVersion] = await Promise.all([
        runText('ioreg', ['-rn', 'product', '-p', 'IODeviceTree']),
        readFile(SYSTEM_VERSION_PLIST, 'utf8').catch(() => undefined),
        runText('sysctl', ['-n', 'hw.model']),
        runText('sysctl', ['-n', 'machdep.cpu.brand_string']),
        runText('sw_vers', ['-productVersion']),
    ]);

    const product = ioregOutput ? parseMacIoregProduct(ioregOutput) : {};
    const model = product.model ?? hwModel;
    const chip = product.chip ?? cleanCpuModel(cpuBrand) ?? cleanCpuModel(cpus()[0]?.model);
    const osVersion = plistXml ? parseSystemVersionPlist(plistXml) : swVersion ? `macOS ${swVersion}` : 'macOS';

    return {
        ...(model && { model }),
        ...(chip && { chip }),
        ...(memory && { memory }),
        ...(osVersion && { osVersion }),
    };
}

async function readLinuxInfo(): Promise<ComputerInfo> {
    const memory = formatMemory(totalmem());
    const chip = cleanCpuModel(cpus()[0]?.model);
    const osRelease = await readFile('/etc/os-release', 'utf8').catch(() => undefined);
    const osVersion = (osRelease && parseOsReleasePrettyName(osRelease)) ?? 'Linux';
    const distro = osRelease ? parseOsReleaseDistro(osRelease) : undefined;

    return {
        ...(chip && { chip }),
        ...(memory && { memory }),
        osVersion,
        ...(distro && { distro }),
    };
}

function readWindowsInfo(): ComputerInfo {
    const memory = formatMemory(totalmem());
    const chip = cleanCpuModel(cpus()[0]?.model);
    const parts = release().split('.').map(Number);
    const build = parts[2];
    const osVersion =
        parts[0] === 10 && Number.isFinite(build) && build >= 22_000
            ? `Windows 11`
            : parts[0] === 10
              ? `Windows 10`
              : `Windows ${release()}`;

    return {
        ...(chip && { chip }),
        ...(memory && { memory }),
        osVersion,
    };
}

/**
 * Reads local hardware and OS summary once per process (`model`, `chip`, `memory`, `osVersion`)
 * so Settings → Machines can present About-style specs without delaying page transitions.
 */
export function readComputerInfo(): Promise<ComputerInfo> {
    cached ??= (async () => {
        if (process.platform === 'darwin') return readDarwinInfo();
        if (process.platform === 'linux') return readLinuxInfo();
        if (process.platform === 'win32') return readWindowsInfo();
        const memory = formatMemory(totalmem());
        const chip = cleanCpuModel(cpus()[0]?.model);
        return {
            ...(chip && { chip }),
            ...(memory && { memory }),
        };
    })();
    return cached;
}
