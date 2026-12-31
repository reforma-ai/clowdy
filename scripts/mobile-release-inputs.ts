export type MobileReleasePlatform = 'android' | 'ios';

const commonInputs = [
    'apps/mobile',
    'packages/app',
    'packages/components',
    'packages/config-typescript',
    'packages/constants',
    'packages/file-manager',
    'packages/i18n',
    'packages/icons',
    'packages/lib',
    'packages/protocol',
    'packages/styles',
    'scripts/observing-components.ts',
    'scripts/opendil-runtime.ts',
    'package.json',
    'bun.lock',
    'bunfig.toml',
    'postcss.config.mjs',
];

export function mobileReleaseInputs(platform: MobileReleasePlatform): string[] {
    const other = platform === 'android' ? 'ios' : 'android';
    return [...commonInputs, `:(exclude)apps/mobile/${other}`];
}
