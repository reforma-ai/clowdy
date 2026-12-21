import { describe, expect, it } from 'vitest';

import { canonicalizeLinuxDistro, parseOsReleaseDistro, sanitizeLinuxDistro } from './distro';

describe('linux distro helpers', () => {
    it('sanitizes valid lowercase distro IDs and rejects invalid values', () => {
        expect(sanitizeLinuxDistro('ubuntu')).toBe('ubuntu');
        expect(sanitizeLinuxDistro('  ArchLinux  ')).toBe('archlinux');
        expect(sanitizeLinuxDistro('opensuse-leap_15.6')).toBe('opensuse-leap_15.6');
        expect(sanitizeLinuxDistro('')).toBeUndefined();
        expect(sanitizeLinuxDistro('   ')).toBeUndefined();
        expect(sanitizeLinuxDistro('ubuntu 24.04')).toBeUndefined();
        expect(sanitizeLinuxDistro('ubuntu;rm -rf /')).toBeUndefined();
        expect(sanitizeLinuxDistro('a'.repeat(65))).toBeUndefined();
        expect(sanitizeLinuxDistro(42)).toBeUndefined();
        expect(sanitizeLinuxDistro(null)).toBeUndefined();
    });

    it('canonicalizes common IDs and aliases', () => {
        expect(canonicalizeLinuxDistro('ubuntu')).toBe('ubuntu');
        expect(canonicalizeLinuxDistro('archlinux')).toBe('arch');
        expect(canonicalizeLinuxDistro('rhel')).toBe('redhat');
        expect(canonicalizeLinuxDistro('redhat')).toBe('redhat');
        expect(canonicalizeLinuxDistro('opensuse-leap')).toBe('opensuse');
        expect(canonicalizeLinuxDistro('opensuse-tumbleweed')).toBe('opensuse');
        expect(canonicalizeLinuxDistro('sles')).toBe('opensuse');
        expect(canonicalizeLinuxDistro('linuxmint')).toBe('linuxmint');
        expect(canonicalizeLinuxDistro('pop')).toBe('pop');
        expect(canonicalizeLinuxDistro('almalinux')).toBe('almalinux');
        expect(canonicalizeLinuxDistro('raspbian')).toBe('raspbian');
        expect(canonicalizeLinuxDistro('kali')).toBe('kali');
        expect(canonicalizeLinuxDistro('nixos')).toBe('nixos');
        expect(canonicalizeLinuxDistro('manjaro-arm')).toBe('manjaro');
        expect(canonicalizeLinuxDistro('gentoo')).toBeUndefined();
    });

    it('parses ID and ID_LIKE from /etc/os-release content', () => {
        expect(parseOsReleaseDistro('NAME="Ubuntu"\nID=ubuntu\nID_LIKE=debian\n')).toBe('ubuntu');
        expect(parseOsReleaseDistro('ID="pop"\nID_LIKE="ubuntu debian"\n')).toBe('pop');
        expect(parseOsReleaseDistro("ID='linuxmint'\nID_LIKE='ubuntu debian'\n")).toBe('linuxmint');
        expect(parseOsReleaseDistro('ID="opensuse-tumbleweed"\nID_LIKE="opensuse suse"\n')).toBe('opensuse');
        expect(parseOsReleaseDistro('ID="archlinux"\n')).toBe('arch');
        expect(parseOsReleaseDistro('ID="rhel"\nID_LIKE="fedora"\n')).toBe('redhat');
        expect(parseOsReleaseDistro('# comment\r\nID="rocky"\r\nID_LIKE="rhel centos fedora"\r\n')).toBe('redhat');
        expect(parseOsReleaseDistro('ID=endeavouros\nID_LIKE=arch\n')).toBe('arch');
        expect(parseOsReleaseDistro('ID=gentoo\n')).toBe('gentoo');
        expect(parseOsReleaseDistro('PRETTY_NAME="Custom Linux"\n')).toBeUndefined();
        expect(parseOsReleaseDistro('ID="bad distro!"\n')).toBeUndefined();
    });
});
