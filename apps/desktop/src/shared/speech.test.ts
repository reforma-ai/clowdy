import { expect, test } from 'vitest';

import { parseSpeechState } from './speech';

const model = { id: 'm', name: 'Model', credit: 'Someone, MIT', url: 'https://example.com', size: 10 };

test.each([
    { status: 'missing' },
    { status: 'ready' },
    { status: 'downloading', received: 3, total: 10 },
    { status: 'failed', detail: 'Network down' },
    { status: 'unsupported', detail: 'Not here' },
])('parses %o', install => {
    expect(parseSpeechState({ model, install })).toEqual({ model, install });
});

test.each([
    null,
    'ready',
    { model },
    { model, install: { status: 'other' } },
    { model, install: { status: 'failed' } },
    { model, install: { status: 'downloading', received: '3', total: 10 } },
    { model: { ...model, size: '10' }, install: { status: 'ready' } },
])('refuses %o', value => {
    expect(parseSpeechState(value)).toBeUndefined();
});
