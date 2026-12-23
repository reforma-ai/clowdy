import { parseOsReleaseDistro } from '@clowdy/protocol';
import { describe, expect, it } from 'vitest';

import {
    formatMemory,
    friendlyDeviceName,
    parseMacIoregProduct,
    parseOsReleasePrettyName,
    parseSystemVersionPlist,
    readComputerInfo,
} from './computerInfo';

describe('computerInfo helpers', () => {
    it('formats byte counts cleanly', () => {
        expect(formatMemory(32 * 1024 ** 3)).toBe('32 GB');
        expect(formatMemory(512 * 1024 ** 2)).toBe('512 MB');
        expect(formatMemory(0)).toBeUndefined();
    });

    it.each([
        ['MacBook Pro (16-inch, 2023)', 'MacBook Pro'],
        ['  MacBook Air (15-inch, M3)  ', 'MacBook Air'],
        ['Mac Studio', 'Mac Studio'],
        ['Mac14,6', undefined],
        ['MacBookPro18,2', undefined],
        ['   ', undefined],
        [undefined, undefined],
    ])('extracts friendly device name from %j as %j', (input, expected) => {
        expect(friendlyDeviceName(input)).toBe(expected);
    });

    it('extracts marketing model and chip from macOS ioreg product output', () => {
        const parsed = parseMacIoregProduct(`
            "product-name" = <"MacBook Pro (16-inch, 2023)">
            "product-soc-name" = <"Apple M2 Max">
        `);

        expect(parsed).toEqual({
            model: 'MacBook Pro (16-inch, 2023)',
            chip: 'Apple M2 Max',
        });
    });

    it('extracts macOS version from SystemVersion.plist XML', () => {
        const parsed = parseSystemVersionPlist(`
            <dict>
                <key>ProductName</key>
                <string>macOS</string>
                <key>ProductUserVisibleVersion</key>
                <string>27.3</string>
            </dict>
        `);

        expect(parsed).toBe('macOS 27.3');
    });

    it('extracts PRETTY_NAME and distro from /etc/os-release', () => {
        const content = 'NAME="Ubuntu"\nID=ubuntu\nID_LIKE=debian\nPRETTY_NAME="Ubuntu 24.04.1 LTS"\n';
        expect(parseOsReleasePrettyName(content)).toBe('Ubuntu 24.04.1 LTS');
        expect(parseOsReleaseDistro(content)).toBe('ubuntu');
    });

    it('reads non-empty specs from the current host and caches the promise', async () => {
        const first = readComputerInfo();
        const second = readComputerInfo();
        expect(first).toBe(second);

        const info = await first;
        expect(info.memory).toMatch(/\d+ (GB|MB)/);
        expect(info.chip).toBeTruthy();
        expect(info.osVersion).toBeTruthy();
    });
});
