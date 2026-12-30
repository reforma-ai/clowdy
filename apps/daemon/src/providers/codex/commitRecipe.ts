import type { Recipe } from '../recipe';

const INSTRUCTIONS = 'You write git commit messages. Reply with the single line asked for, nothing else.';

/**
 * Codex's `codex exec` with everything it lets go of switched off, as https://github.com/reforma-ai/clowdy/blob/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/git-integration/research/spikes.md (Spike A) measured it on `codex-cli 0.171.0`: the person's
 * config is ignored (`--ignore-user-config`, so no MCP servers, plugins or hooks, and the model and effort are set here), the cheapest model at low effort, no shell, no plan,
 * no agents, no skills list, no environment or permission blocks, no project documents, the built-in instructions replaced by one line, and nothing written to disk
 * (`--ephemeral`, a read-only sandbox). About 6.3K tokens and 4 s instead of 21.5K and 7.4 s. `exec` and `wait` stay in the request, which the model catalog forces. The features are
 * switched with `-c features.<name>=false`, which a Codex that has dropped one still takes (`--disable` stops with an error). `--ignore-user-config` also drops a gateway or
 * provider the person set in their `config.toml`: such a person gets no message, and the box says so.
 */
export const codexCommitRecipe: Recipe = {
    instructions: INSTRUCTIONS,
    asFile: true,
    args: instructions => [
        'exec',
        '--ephemeral',
        '--skip-git-repo-check',
        '-s',
        'read-only',
        '--ignore-user-config',
        '--ignore-rules',
        '-m',
        'gpt-6-luna',
        '-c',
        'model_reasoning_effort=low',
        '-c',
        'agents.enabled=false',
        '-c',
        'tools.experimental_request_user_input.enabled=false',
        '-c',
        'tools.update_plan.enabled=false',
        '-c',
        'skills.include_instructions=false',
        '-c',
        'include_environment_context=false',
        '-c',
        'include_permissions_instructions=false',
        '-c',
        'include_collaboration_mode_instructions=false',
        '-c',
        'include_apps_instructions=false',
        '-c',
        'project_doc_max_bytes=0',
        // A TOML string: JSON's escapes are TOML's for a path.
        '-c',
        `model_instructions_file=${JSON.stringify(instructions)}`,
        '-c',
        'features.shell_tool=false',
        '-c',
        'features.sleep_tool=false',
        '-c',
        'features.view_image=false',
        '-c',
        'features.plugins=false',
        '-c',
        'features.apps=false',
        '-c',
        'features.goals=false',
        '--json',
        '-',
    ],
    answer: run => {
        if (run.code !== 0) return undefined;

        let answer: string | undefined;

        // One JSON event a line; the answer is the last finished `agent_message`, and a failed turn is no answer whatever came before it.
        for (const line of run.stdout.split('\n')) {
            let event: { type?: unknown; item?: { type?: unknown; text?: unknown } } | undefined;

            try {
                event = JSON.parse(line) as typeof event;
            } catch {
                continue;
            }

            if (event?.type === 'turn.failed') return undefined;

            if (
                event?.type === 'item.completed' &&
                event.item?.type === 'agent_message' &&
                typeof event.item.text === 'string'
            )
                answer = event.item.text;
        }

        return answer;
    },
};
