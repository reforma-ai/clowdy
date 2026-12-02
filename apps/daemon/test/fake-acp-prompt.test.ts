import { expect, test } from 'bun:test';

import { PULL_REQUEST_ATTRIBUTION_TURN } from '../src/runs/prompts';
import { scriptLines } from './fake-acp-prompt';

test('only the trailing runtime instruction is excluded from script directives', () => {
    const message = `say first\n${PULL_REQUEST_ATTRIBUTION_TURN}\nsay last`;
    expect(scriptLines(`${message}\n\n${PULL_REQUEST_ATTRIBUTION_TURN}`)).toEqual([
        'say first',
        PULL_REQUEST_ATTRIBUTION_TURN,
        'say last',
    ]);
    expect(scriptLines('say first\nsay last')).toEqual(['say first', 'say last']);
    expect(scriptLines(`say first\nsay last\n\n${PULL_REQUEST_ATTRIBUTION_TURN}`)).toEqual(['say first', 'say last']);
    expect(scriptLines(`say last\n\n${PULL_REQUEST_ATTRIBUTION_TURN} extra`)).toEqual([
        'say last',
        '',
        `${PULL_REQUEST_ATTRIBUTION_TURN} extra`,
    ]);
});
