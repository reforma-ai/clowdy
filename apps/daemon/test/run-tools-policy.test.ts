import { expect, test } from 'bun:test';

import { isQuestionTool } from '../src/runs/run-tools';

test('only Cursor treats its unnamed MCP title as a question', () => {
    expect(isQuestionTool('MCP: tool', 'cursor')).toBe(true);
    expect(isQuestionTool('MCP: tool', 'claude')).toBe(false);
    expect(isQuestionTool('MCP: tool', 'custom')).toBe(false);
    expect(isQuestionTool('ask_user', 'custom')).toBe(true);
});
