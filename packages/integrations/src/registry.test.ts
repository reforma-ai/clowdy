import { describe, expect, it } from 'vitest';

import { INTEGRATIONS, integrationRegistry } from './index';

import type { IntegrationDescription } from '@clowdy/protocol';
import type { IntegrationModule } from './module';

const words = (text: string) => ({ en: text, es: text, ru: text });
const moduleOf = (more: Partial<IntegrationDescription> = {}, parts: Partial<IntegrationModule> = {}) =>
    ({
        connect: async () => ({ name: 'Tickets', values: {} }),
        verify: () => true,
        ...parts,
        description: {
            id: 'tickets',
            name: 'Tickets',
            fields: [{ id: 'token', label: words('Token') }],
            triggers: [
                {
                    id: 'opened',
                    label: words('A ticket is opened'),
                    conditions: [{ id: 'queue', label: words('Queue'), values: 'text' }],
                },
            ],
            ...more,
        },
    }) as IntegrationModule;

describe('the registry of integrations', () => {
    it('holds the services Cloud is built with', () => {
        expect([...integrationRegistry(INTEGRATIONS).keys()]).toEqual(INTEGRATIONS.map(each => each.description.id));
        expect([...integrationRegistry([moduleOf(), moduleOf({ id: 'chat' })]).keys()]).toEqual(['tickets', 'chat']);
    });

    it.each([
        [[moduleOf(), moduleOf()], 'Two integrations'],
        [[moduleOf({ id: 'No spaces' })], 'not a valid integration'],
        [[moduleOf({ fields: [{ id: 'token', label: { ...words('Token'), ru: ' ' } }] })], 'every language'],
        [[moduleOf({ fields: ['a', 'a'].map(id => ({ id, label: words('A') })) })], 'there twice'],
        [
            [
                moduleOf({
                    triggers: [
                        {
                            id: 'opened',
                            label: words('Opened'),
                            conditions: [{ id: 'a.b', label: words('A'), values: 'text' }],
                        },
                    ],
                }),
            ],
            'not a valid ID',
        ],
        [[moduleOf({}, { verify: undefined })], 'either its own address'],
        [[moduleOf({ signIn: true })], 'either its own address'],
        [[moduleOf({}, { shared: {} as IntegrationModule['shared'] })], 'either its own address'],
    ])('refuses a description that is not whole', (modules, message) => {
        expect(() => integrationRegistry(modules)).toThrow(message);
    });
});
