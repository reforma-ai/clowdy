// @vitest-environment node
import { expect, it } from 'vitest';

import {
    mobileReleaseInputs,
    mobileShellDependencyInputs,
    mobileShellReleaseInputs,
    mobileWebReleaseInputs,
} from './mobile-release-inputs';

it('separates web source and shared packages from platform-specific shell inputs', () => {
    expect(mobileWebReleaseInputs).toContain('packages/app');
    expect(mobileWebReleaseInputs).toContain('apps/mobile/src');
    expect(mobileWebReleaseInputs).not.toContain('apps/mobile/android');
    expect(mobileWebReleaseInputs).not.toContain('apps/mobile/ios');
    for (const platform of ['android', 'ios'] as const) {
        expect(mobileShellReleaseInputs(platform)).toEqual([
            `apps/mobile/${platform}`,
            'apps/mobile/capacitor.config.ts',
            'apps/mobile/package.json',
            'bun.lock',
        ]);
        expect(mobileReleaseInputs(platform)).toEqual(expect.arrayContaining(mobileWebReleaseInputs));
        expect(mobileReleaseInputs(platform)).toContain(`apps/mobile/${platform}`);
    }
});

const pkg = (version = '0.2.0', react = '19', capacitor = '9') =>
    JSON.stringify({
        version,
        dependencies: { react, '@capacitor/core': capacitor },
    });
const lock = (react = '19', capacitor = '9', child = '1') =>
    JSON.stringify({
        packages: {
            react: [react],
            '@capacitor/core': [capacitor, '', { dependencies: { 'native-child': child } }],
            'native-child': [child],
        },
    });

it('ignores web dependency churn while tracking shell version and native dependency graph', () => {
    const baseline = mobileShellDependencyInputs(pkg(), lock());
    expect(mobileShellDependencyInputs(pkg('0.2.0', '20'), lock('20'))).toBe(baseline);
    expect(mobileShellDependencyInputs(pkg('0.3.0'), lock())).not.toBe(baseline);
    expect(mobileShellDependencyInputs(pkg('0.2.0', '19', '10'), lock('19', '10'))).not.toBe(baseline);
    expect(mobileShellDependencyInputs(pkg(), lock('19', '9', '2'))).not.toBe(baseline);
});

it('supports Bun trailing commas and terminates cycles in native dependency metadata', () => {
    const withCycle = '{"packages":{"@capacitor/core":["9","",{"dependencies":{"@capacitor/core":"9",},},],},}';
    expect(mobileShellDependencyInputs(pkg(), withCycle)).toContain('@capacitor/core');
});

it('follows Bun nested resolutions instead of an unrelated root dependency version', () => {
    const nested = (root: string, native: string) =>
        JSON.stringify({
            packages: {
                '@capacitor/core': ['9', '', { dependencies: { child: '1' } }],
                child: [root],
                '@capacitor/core/child': [native],
            },
        });
    const baseline = mobileShellDependencyInputs(pkg(), nested('1', '2'));
    expect(mobileShellDependencyInputs(pkg(), nested('3', '2'))).toBe(baseline);
    expect(mobileShellDependencyInputs(pkg(), nested('1', '3'))).not.toBe(baseline);
});
