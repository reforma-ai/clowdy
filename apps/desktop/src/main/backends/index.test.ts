import { expect, test } from 'vitest';

import { cloudBackendUrl, DEFAULT_CLOUD_BACKEND_URL } from './index';

test('uses the default cloud URL when the environment override is empty', () => {
    expect(cloudBackendUrl({ CLOWDY_CLOUD_URL: ' ' })).toBe(DEFAULT_CLOUD_BACKEND_URL);
});

test.each([
    [' https://custom.example:8443/ ', 'https://custom.example:8443'],
    ['http://127.0.0.1:8080', 'http://127.0.0.1:8080'],
    ['http://localhost:8080', 'http://localhost:8080'],
    ['http://[::1]:8080/', 'http://[::1]:8080'],
])('validates and normalizes the cloud override %s', (url, expected) => {
    expect(cloudBackendUrl({ CLOWDY_CLOUD_URL: url })).toBe(expected);
});

test.each(['http://remote.example', 'https://user:pass@custom.example', 'https://custom.example/path', 'bad'])(
    'refuses an invalid cloud override %s',
    url => {
        expect(() => cloudBackendUrl({ CLOWDY_CLOUD_URL: url })).toThrow();
    }
);
