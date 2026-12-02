import type { Recipe } from '../generate';

const INSTRUCTIONS = 'You write git commit messages. Reply with the single line asked for, nothing else.';

/**
 * Claude Code's `claude -p` with every tool, MCP server, skill, hook, memory block and `CLAUDE.md` switched off and one line as the system prompt, as Spike A2 measured it on `claude`
 * 2.1.312 and `haiku` at low effort: 2.1K tokens and about 3 s, no tool schema in the request at all (Claude can drop every tool, Codex cannot). The settings are the person's own user
 * settings (`--setting-sources user`, so a login or gateway kept there still works) with auto memory and hooks off and every `CLAUDE.md` excluded. `--bare` is not used: it never reads the
 * subscription login. `MAX_THINKING_TOKENS=0` keeps the model from thinking (on the older `claude` 2.1.83 it was the difference of 24 s and 1.9 s), and **every `CLAUDE*` and `ANTHROPIC*`
 * variable is left out of the run's environment**: a daemon started from a Claude Code session carries `CLAUDE_CODE_ENTRYPOINT=claude-vscode`, which alone made the run load the claude.ai
 * connectors and cost 39K tokens, and a `CLAUDECODE` makes a nested `claude` behave as a sub-session. The price: a person whose login or gateway is set by such a variable
 * (`CLAUDE_CONFIG_DIR`, an API key, Bedrock or Vertex) gets no message from this agent, and the next one in the table is tried. The answer is the `result` of the JSON `claude` prints, and
 * `is_error` is a failure whatever the exit code says.
 */
export const claudeCommitRecipe: Recipe = {
    instructions: INSTRUCTIONS,
    args: instructions => [
        '-p',
        '--output-format',
        'json',
        '--no-session-persistence',
        '--model',
        'haiku',
        '--effort',
        'low',
        '--tools',
        '',
        '--strict-mcp-config',
        '--disable-slash-commands',
        '--setting-sources',
        'user',
        '--settings',
        JSON.stringify({ autoMemoryEnabled: false, disableAllHooks: true, claudeMdExcludes: ['**/CLAUDE.md'] }),
        '--system-prompt',
        instructions,
    ],
    env: { MAX_THINKING_TOKENS: '0' },
    scrub: /^(?:CLAUDE|ANTHROPIC)/i,
    answer: run => {
        if (run.code !== 0) return undefined;

        let printed: unknown;

        try {
            printed = JSON.parse(run.stdout);
        } catch {
            return undefined;
        }

        // One result object; a client that streams prints an array of messages whose last is the result.
        const result = (
            Array.isArray(printed)
                ? printed.findLast(entry => (entry as { type?: unknown } | null)?.type === 'result')
                : printed
        ) as { is_error?: unknown; result?: unknown } | null | undefined;

        return result?.is_error !== true && typeof result?.result === 'string' ? result.result : undefined;
    },
};
