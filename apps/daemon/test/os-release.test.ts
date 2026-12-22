import { describe, expect, test } from 'bun:test';

import { detectLinuxDistro } from '../src/osRelease';

describe('detectLinuxDistro', () => {
    test('returns undefined on non-Linux platforms', () => {
        expect(detectLinuxDistro('darwin', () => 'ID=ubuntu\n')).toBeUndefined();
        expect(detectLinuxDistro('win32', () => 'ID=debian\n')).toBeUndefined();
    });

    test('parses and normalizes /etc/os-release on Linux', () => {
        expect(detectLinuxDistro('linux', () => 'NAME="Ubuntu"\nID=ubuntu\nID_LIKE=debian\n')).toBe('ubuntu');
        expect(detectLinuxDistro('linux', () => 'ID="opensuse-tumbleweed"\n')).toBe('opensuse');
        expect(detectLinuxDistro('linux', () => 'ID="rocky"\nID_LIKE="rhel centos fedora"\n')).toBe('redhat');
        expect(detectLinuxDistro('linux', () => 'ID=gentoo\n')).toBe('gentoo');
        expect(detectLinuxDistro('linux', () => undefined)).toBeUndefined();
    });
});
