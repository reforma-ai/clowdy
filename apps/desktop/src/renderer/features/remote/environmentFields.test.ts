import { describe, expect, it } from 'vitest';

import { EMPTY_FIELDS, fieldsOf, inputOf, isChanged, validateFields } from './environmentFields';

import type { RemoteEnvironment } from '../../../shared/remote';
import type { EnvironmentFields } from './environmentFields';

const valid: EnvironmentFields = { ...EMPTY_FIELDS, name: 'Build server', host: 'build.example.com' };

describe('validateFields', () => {
    it('accepts a name and a host alone', () => {
        expect(validateFields(valid)).toEqual({});
    });

    it('requires a host but permits an empty name', () => {
        expect(validateFields(EMPTY_FIELDS)).toEqual({
            host: 'Enter a host name or an address',
        });
        expect(validateFields({ ...valid, name: '   ' }).name).toBeUndefined();
    });

    it('refuses a host that ssh could read as an option or that has spaces', () => {
        for (const host of ['-oProxyCommand=x', 'two words', 'a;b', 'host/x']) {
            expect(validateFields({ ...valid, host }).host, host).toBeDefined();
        }

        for (const host of ['build.example.com', '192.168.1.40', '2001:db8::1', 'my-alias']) {
            expect(validateFields({ ...valid, host }).host, host).toBeUndefined();
        }
    });

    it('checks the user with the same rule as the main process', () => {
        expect(validateFields({ ...valid, user: 'deploy' }).user).toBeUndefined();
        expect(validateFields({ ...valid, user: 'two words' }).user).toBeDefined();
        expect(validateFields({ ...valid, user: '-x' }).user).toBeDefined();
    });

    it('takes a port from 1 to 65535 and nothing else', () => {
        expect(validateFields({ ...valid, port: '' }).port).toBeUndefined();
        expect(validateFields({ ...valid, port: '2222' }).port).toBeUndefined();

        for (const port of ['0', '65536', '22.5', 'ssh', '-1']) {
            expect(validateFields({ ...valid, port }).port, port).toBe('Use a number from 1 to 65535');
        }
    });

    it('refuses a key file or a data folder that starts with a dash or holds a line break', () => {
        expect(validateFields({ ...valid, identityFile: '~/.ssh/id_ed25519' }).identityFile).toBeUndefined();
        expect(validateFields({ ...valid, identityFile: '-oX=y' }).identityFile).toBeDefined();
        expect(validateFields({ ...valid, dataDir: '/srv/clowdy\nrm' }).dataDir).toBeDefined();
        expect(validateFields({ ...valid, dataDir: '/srv/clowdy' }).dataDir).toBeUndefined();
    });

    it('limits the name to 60 characters', () => {
        expect(validateFields({ ...valid, name: 'x'.repeat(60) }).name).toBeUndefined();
        expect(validateFields({ ...valid, name: 'x'.repeat(61) }).name).toBeDefined();
    });
});

describe('inputOf', () => {
    it('accepts user@host and defaults the name to the host', () => {
        const fields = { ...EMPTY_FIELDS, host: 'deploy@build.example.com' };

        expect(validateFields(fields)).toEqual({});
        expect(inputOf(fields)).toEqual({ name: 'build.example.com', host: 'build.example.com', user: 'deploy' });
        expect(validateFields({ ...fields, user: 'other' }).user).toBeDefined();
        expect(validateFields({ ...fields, host: 'a@b@c' }).host).toBeDefined();
    });
    it.each([
        'host:0',
        'host:65536',
        'host:abc',
        '[2001:db8::1',
        'user@@host',
        'host:22:bad',
        '[2001:::1]:22',
        '2001:::1',
    ])('rejects malformed target %s', host => {
        expect(validateFields({ ...valid, host }).host).toBeDefined();
    });

    it('accepts an SSH alias with a port and refuses a duplicate port', () => {
        const fields = { ...EMPTY_FIELDS, host: 'build-alias:2200' };
        expect(inputOf(fields)).toEqual({ name: 'build-alias', host: 'build-alias', port: 2200 });
        expect(validateFields({ ...fields, port: '22' }).port).toBeDefined();
    });

    it('trims the fields and leaves out the optional ones that are empty', () => {
        expect(inputOf({ ...valid, name: ' Build server ', host: ' build.example.com ' })).toEqual({
            name: 'Build server',
            host: 'build.example.com',
        });
    });

    it('turns the port into a number and keeps every optional field that is filled in', () => {
        expect(
            inputOf(
                { ...valid, user: 'deploy', port: '2222', identityFile: '~/.ssh/k', dataDir: '/srv/clowdy' },
                'env_1'
            )
        ).toEqual({
            id: 'env_1',
            name: 'Build server',
            host: 'build.example.com',
            user: 'deploy',
            port: 2222,
            identityFile: '~/.ssh/k',
            dataDir: '/srv/clowdy',
        });
    });
});

describe('fieldsOf and isChanged', () => {
    const environment: RemoteEnvironment = { id: 'env_1', name: 'Lab', host: 'lab', port: 2222, user: 'max' };

    it('fills the form from the environment', () => {
        expect(fieldsOf(environment)).toEqual({ ...EMPTY_FIELDS, name: 'Lab', host: 'lab', user: 'max', port: '2222' });
        expect(fieldsOf()).toEqual(EMPTY_FIELDS);
    });

    it('sees a change, and ignores spaces around a field', () => {
        expect(isChanged(fieldsOf(environment), environment)).toBe(false);
        expect(isChanged({ ...fieldsOf(environment), name: ' Lab ' }, environment)).toBe(false);
        expect(isChanged({ ...fieldsOf(environment), port: '22' }, environment)).toBe(true);
    });
});
