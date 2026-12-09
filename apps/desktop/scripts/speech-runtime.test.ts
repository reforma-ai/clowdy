import { createHash } from 'node:crypto';
import { expect, test } from 'vitest';

import { matchesIntegrity, SPEECH_PACKAGES, speechPackageUrl } from './speech-runtime';

test('checks an npm sha512 integrity string', () => {
    const bytes = new TextEncoder().encode('package');
    const integrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;

    expect(matchesIntegrity(bytes, integrity)).toBe(true);
    expect(matchesIntegrity(new TextEncoder().encode('other'), integrity)).toBe(false);
    expect(matchesIntegrity(bytes, integrity.replace('sha512', 'sha1'))).toBe(false);
    expect(matchesIntegrity(bytes, 'sha512-')).toBe(false);
});

test('pins a package for every desktop target', () => {
    expect(Object.keys(SPEECH_PACKAGES).sort()).toEqual(['darwin-arm64', 'darwin-x64', 'win32-arm64', 'win32-x64']);
    expect(speechPackageUrl('win32-x64')).toBe(
        'https://registry.npmjs.org/sherpa-onnx-win-x64/-/sherpa-onnx-win-x64-2.0.3.tgz'
    );
});
