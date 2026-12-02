import { expect, test } from 'bun:test';

import { AgentRegistry } from '../src/engine/acp/registry';
import { isQuestionTool } from '../src/runs/run-tools';

test('question titles come from the active provider and canonical ask_user remains universal', () => {
    const agents = new AgentRegistry({
        providers: [
            {
                spec: {
                    id: 'extra',
                    name: 'Extra',
                    programs: ['extra'],
                    launch: { kind: 'binary', args: [] },
                    questionToolTitles: ['Question title'],
                },
            },
        ],
    });
    expect(isQuestionTool('Question title', agents.questionToolTitles('extra'))).toBe(true);
    expect(isQuestionTool('Question title', agents.questionToolTitles('custom'))).toBe(false);
    expect(isQuestionTool('MCP: tool', agents.questionToolTitles('cursor'))).toBe(false);
    expect(isQuestionTool('ask_user', agents.questionToolTitles('custom'))).toBe(true);
});
