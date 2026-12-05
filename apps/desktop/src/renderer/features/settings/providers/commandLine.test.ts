import { describe, expect, it } from 'vitest';

import { formatCommandLine, parseCommandLine } from './commandLine';

describe('custom agent command line', () => {
    it.each([
        ['hermes acp', ['hermes', 'acp']],
        [
            '"/Applications/My Agent/agent" acp --model "model name"',
            ['/Applications/My Agent/agent', 'acp', '--model', 'model name'],
        ],
        [String.raw`"C:\Program Files\Agent\agent.exe" acp`, [String.raw`C:\Program Files\Agent\agent.exe`, 'acp']],
        ["agent '' '$HOME' ';'", ['agent', '', '$HOME', ';']],
        [String.raw`/path\ with\ spaces/agent acp`, ['/path with spaces/agent', 'acp']],
        [String.raw`agent C:\folder\ --flag`, ['agent', 'C:\\folder\\', '--flag']],
        [String.raw`agent \\server\share\ --flag`, ['agent', '\\\\server\\share\\', '--flag']],
        [String.raw`agent "C:\folder\\"`, ['agent', 'C:\\folder\\']],
    ])('keeps the argument boundaries in %s', (line, expected) => {
        expect(parseCommandLine(line)).toEqual(expected);
    });

    it('rejects an unfinished quote', () => {
        expect(parseCommandLine('agent "unfinished')).toBeUndefined();
    });

    it('preserves saved arguments when displayed and saved again', () => {
        const values = ['C:\\Program Files\\agent.exe', '', 'one two', "it's here", 'back\\', '$HOME'];
        expect(parseCommandLine(formatCommandLine(values[0]!, values.slice(1)))).toEqual(values);
    });
});
