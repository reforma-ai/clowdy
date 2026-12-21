import { expect, test } from 'bun:test';
import { DEFAULT_CLOUD_BACKEND_URL } from '@clowdy/protocol';

import { normalizeCliBackendUrl, parseWorkerCliArgs } from '../src/backend/worker/cliArgs';

test('pair without code defaults to the hosted Clowdy Cloud URL and enters interactive mode', () => {
    expect(parseWorkerCliArgs(['pair'])).toEqual({
        command: 'pair-interactive',
        url: DEFAULT_CLOUD_BACKEND_URL,
        name: undefined,
        caPath: undefined,
        json: false,
    });
    expect(parseWorkerCliArgs(['pair', 'https://b.example'])).toEqual({
        command: 'pair-interactive',
        url: 'https://b.example',
        name: undefined,
        caPath: undefined,
        json: false,
    });
    expect(parseWorkerCliArgs(['remote', '--name=box', '--json'])).toEqual({
        command: 'pair-interactive',
        url: DEFAULT_CLOUD_BACKEND_URL,
        name: 'box',
        caPath: undefined,
        json: true,
    });
});

test('pair accepts --code, --url, and --host in both flag=value and space-separated forms', () => {
    expect(parseWorkerCliArgs(['pair', '--code=K7QX-92MD'])).toEqual({
        command: 'pair-code',
        url: DEFAULT_CLOUD_BACKEND_URL,
        code: 'K7QX-92MD',
        name: undefined,
        caPath: undefined,
        json: false,
    });
    expect(parseWorkerCliArgs(['pair', '--code=K7QX-92MD', 'My box'])).toEqual({
        command: 'pair-code',
        url: DEFAULT_CLOUD_BACKEND_URL,
        code: 'K7QX-92MD',
        name: 'My box',
        caPath: undefined,
        json: false,
    });
    expect(
        parseWorkerCliArgs(['pair', '--host=self.example', '--code', 'ABCD', '--name', 'Build', '--ca=ca.pem'])
    ).toEqual({
        command: 'pair-code',
        url: 'https://self.example',
        code: 'ABCD',
        name: 'Build',
        caPath: 'ca.pem',
        json: false,
    });
});

test('pair preserves positional arguments with or without URL, including hyphen-prefixed base64url codes', () => {
    expect(parseWorkerCliArgs(['pair', '-3mS04aXKYWUQbMJ2YNkcw'])).toEqual({
        command: 'pair-code',
        url: DEFAULT_CLOUD_BACKEND_URL,
        code: '-3mS04aXKYWUQbMJ2YNkcw',
        name: undefined,
        caPath: undefined,
        json: false,
    });
    expect(parseWorkerCliArgs(['pair', '--3mS04aXKYWUQbMJ2YNkc'])).toEqual({
        command: 'pair-code',
        url: DEFAULT_CLOUD_BACKEND_URL,
        code: '--3mS04aXKYWUQbMJ2YNkc',
        name: undefined,
        caPath: undefined,
        json: false,
    });
    expect(parseWorkerCliArgs(['pair', '--code=-3mS04aXKYWUQbMJ2YNkcw'])).toEqual({
        command: 'pair-code',
        url: DEFAULT_CLOUD_BACKEND_URL,
        code: '-3mS04aXKYWUQbMJ2YNkcw',
        name: undefined,
        caPath: undefined,
        json: false,
    });
    expect(parseWorkerCliArgs(['pair', 'K7QX-92MD', 'My box'])).toEqual({
        command: 'pair-code',
        url: DEFAULT_CLOUD_BACKEND_URL,
        code: 'K7QX-92MD',
        name: 'My box',
        caPath: undefined,
        json: false,
    });
    expect(parseWorkerCliArgs(['pair', 'http://127.0.0.1:8080/', 'CODE', 'Laptop', '--json'])).toEqual({
        command: 'pair-code',
        url: 'http://127.0.0.1:8080',
        code: 'CODE',
        name: 'Laptop',
        caPath: undefined,
        json: true,
    });
});

test('rejects duplicate values, missing/empty option values, and unknown options', () => {
    expect(() => parseWorkerCliArgs(['pair', '--code=A', 'B', 'C'])).toThrow(/unexpected argument C/);
    expect(() => parseWorkerCliArgs(['pair', '--url=https://a.test', 'https://b.test', 'A'])).toThrow(
        /backend URL once/
    );
    expect(() => parseWorkerCliArgs(['pair', '--code='])).toThrow(/needs a value/);
    expect(() => parseWorkerCliArgs(['pair', '--code', '--json'])).toThrow(/needs a value/);
    expect(() => parseWorkerCliArgs(['pair', '-h'])).toThrow(/unknown option -h/);
    expect(() => parseWorkerCliArgs(['pair', '--already-paired'])).toThrow(/unknown option --already-paired/);
    expect(() => parseWorkerCliArgs(['pair', '--unknown=1'])).toThrow(/unknown option --unknown=1/);
    expect(normalizeCliBackendUrl('cloud.clowdy.app/')).toBe('https://cloud.clowdy.app');
});

test('client-trust requires an enrolled backend ID and accepts an explicit request ID', () => {
    expect(parseWorkerCliArgs(['client-trust', 'backend_test'])).toEqual({
        command: 'client-trust',
        backendId: 'backend_test',
        requestId: undefined,
    });
    expect(parseWorkerCliArgs(['client-trust', 'backend_test', 'request_test'])).toEqual({
        command: 'client-trust',
        backendId: 'backend_test',
        requestId: 'request_test',
    });
    for (const args of [[], ['--url=https://other.invalid'], ['backend_test', '--code=OTHER']]) {
        expect(() => parseWorkerCliArgs(['client-trust', ...args])).toThrow('Expected client-trust');
    }
});
