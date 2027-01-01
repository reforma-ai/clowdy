// @vitest-environment node
import { expect, it, vi } from 'vitest';

import {
    createMobilePrerelease,
    mobileOtaTags,
    mobileReleaseTag,
    mobileReleaseTags,
    publishedBuildCode,
    publishedMobileBuild,
    releaseChannel,
} from './release-channel';

const github = vi.hoisted(() => ({ createPrerelease: vi.fn() }));
vi.mock('../../desktop/scripts/github', () => github);

it('has one native shell identity and two web feeds', async () => {
    expect(mobileReleaseTag).toBe('mobile');
    expect(new Set(Object.values(mobileReleaseTags))).toEqual(new Set(['mobile']));
    expect(mobileOtaTags).toEqual({ stable: 'mobile-ota', dev: 'mobile-ota-dev' });
    expect(releaseChannel()).toBe('stable');
    expect(releaseChannel('nightly')).toBe('stable');
    expect(() => releaseChannel('other')).toThrow();
    await createMobilePrerelease('stable', 'revision');
    expect(github.createPrerelease).toHaveBeenCalledWith(
        expect.objectContaining({ tag: 'mobile', title: 'Clowdy mobile builds' })
    );
});

it('validates shell receipt build numbers', () => {
    expect(publishedBuildCode(undefined)).toBe(0);
    expect(publishedBuildCode('{"versionCode":42}')).toBe(42);
    expect(() => publishedBuildCode('{"versionCode":0}')).toThrow();
});

it.each([
    { metadata: { version: '0.2.0' }, expected: '0.2.0' },
    { metadata: { shellVersion: '0.2.0' }, expected: '0.2.0' },
    { metadata: { version: '0.2.6800', shellVersion: '0.2.0' }, expected: '0.2.0' },
    { metadata: { version: 'invalid', shellVersion: '0.2.0' }, expected: '0.2.0' },
    { metadata: { version: '0.2.0-dev' }, expected: undefined },
    { metadata: { version: 42 }, expected: undefined },
    { metadata: {}, expected: undefined },
])('reads a valid shell version from receipt %j', ({ metadata, expected }) => {
    expect(publishedMobileBuild(JSON.stringify({ versionCode: 42, ...metadata })).version).toBe(expected);
});
