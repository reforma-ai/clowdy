import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { commitMessageSetting, GIT_ATTRIBUTION_SETTING } from '../../engine/acp/catalog';
import { modePermissions } from '../permissions';
import { claudeAccount } from './account';
import { claudeCommitRecipe } from './commitRecipe';
import { claudeModels } from './models';
import { claudePullRequest } from './prRecipe';
import { claudeTitleRecipe } from './titleRecipe';

import type { RoleContextAdapter, SettingEffect } from '../../engine/acp/catalog';
import type { Provider } from '../types';

/** A settings file that cannot be inspected is not proof that no policy exists. */
function hasSettingsOrUnknown(path: string): boolean {
    try {
        statSync(path);
        return true;
    } catch (error) {
        return (error as NodeJS.ErrnoException).code !== 'ENOENT';
    }
}

/**
 * Clowdy's own command, which the agent runs in its shell for tasks and threads: a preset that asks lets it through, so the person is not asked
 * about the runtime's own calls (the adapter hands `_meta.claudeCode.options.allowedTools` to the SDK as permission rules).
 */
const CLOWDY_COMMAND: SettingEffect = { providerData: { allowedTools: ['Bash(clowdy:*)'] } };

/**
 * Claude Code and its adapter refuse `bypassPermissions` to root unless the environment says that the machine is a sandbox, and the session then runs
 * on Claude's own default mode. Full access is the person's choice for this device, so a daemon that runs as root says it, for that preset only.
 */
export const fullAccessEffect = (uid = process.geteuid?.()): SettingEffect =>
    uid === 0 ? { env: { IS_SANDBOX: '1' } } : {};

/**
 * Claude Code: a role's choices go into the SDK options the pinned adapter spreads into `query` on new, resumed and forked sessions
 * (`claude-agent-acp@0.115.1`, `dist/v2/agent.js`, before the session's own `mcpServers`, permission mode and callback). `strictMcpConfig` loads only
 * the MCP servers of the session request, which is where the runtime's own server is, and none of the person's (user and project settings, plugins,
 * `.mcp.json`); `skills: []` lists no skill to the model and adds no `Skill(...)` permission rule (`sdk.d.ts` and `sdk.mjs` of the SDK 0.3.337 the
 * adapter pins). Setting sources, permissions and hooks stay as they are. Only all of the person's servers can be left out: keeping some would mean
 * passing their configuration, which is theirs.
 */
const claudeRoleContext: RoleContextAdapter = {
    skillCatalog: true,
    mcpServers: 'none',
    apply(start, context) {
        const record = (value: unknown): value is Record<string, unknown> =>
            typeof value === 'object' && value !== null && !Array.isArray(value);
        const meta = start.sessionMeta ?? {};
        const claudeCode = record(meta.claudeCode) ? meta.claudeCode : {};
        const options = record(claudeCode.options) ? claudeCode.options : {};
        return {
            ...start,
            sessionMeta: {
                ...meta,
                claudeCode: {
                    ...claudeCode,
                    options: {
                        ...options,
                        ...(context.skillCatalog === false && { skills: [] }),
                        ...(context.mcpServers && { strictMcpConfig: true }),
                    },
                },
            },
        };
    },
};

export const claude: Provider = {
    managedNpm: {
        package: '@anthropic-ai/claude-code',
        binary: 'claude',
        postinstall: 'install.cjs',
        managedEnv: { DISABLE_UPDATES: '1' },
        unavailable: action => {
            // MDM and server-managed policies cannot be inferred from local files.
            if (action === 'update') return 'Claude update policy is unknown; use the update guide';
            const config = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude');
            const managed =
                process.platform === 'darwin'
                    ? '/Library/Application Support/ClaudeCode/managed-settings.json'
                    : '/etc/claude-code/managed-settings.json';
            return process.env.DISABLE_UPDATES === '1' ||
                hasSettingsOrUnknown(join(config, 'settings.json')) ||
                hasSettingsOrUnknown(managed)
                ? 'Claude settings or update policy may pin its version; use the installation guide'
                : undefined;
        },
    },
    async latestRelease(fetcher, signal) {
        const response = await fetcher('https://registry.npmjs.org/@anthropic-ai%2fclaude-code/latest', { signal });
        if (!response.ok) throw new Error('Cannot read the Claude release');
        const data: unknown = await response.json();
        if (!data || typeof data !== 'object' || !('version' in data) || typeof data.version !== 'string')
            throw new Error('Invalid Claude release');
        return data.version;
    },
    // The native installer of the setup page ("Native Install (Recommended)"; read, not run, on 2026-12-02): it downloads a checksummed binary into `~/.local/bin` and runs
    // `claude install`, asks nothing, and the copy updates itself and answers `claude update`. The npm copy needs `install.cjs`, cannot update through Clowdy ("update policy is
    // unknown") and has its own updates switched off, so it comes second.
    installer: { url: 'https://claude.ai/install.sh', shell: 'bash', preferred: true },
    wingetPackage: 'Anthropic.ClaudeCode',
    installGuide: 'https://code.claude.com/docs/en/setup',
    updateGuide: 'https://code.claude.com/docs/en/setup',
    // `claude update` (its `--help`: "Check for updates and install if available; package-manager installs update through the package manager"), for the copy the person installed.
    updater: { args: ['update'] },
    gitTextPriority: 1,
    pullRequest: { kind: 'comparison', run: claudePullRequest },
    commitMessage: { kind: 'process', recipe: claudeCommitRecipe },
    chatTitle: { kind: 'process', recipe: claudeTitleRecipe },
    spec: {
        id: 'claude',
        name: 'Claude Code',
        runCap: 6,
        foldEffects: foldToolRules,
        programs: ['claude'],
        installDirs: ['.claude/local'],
        elicitation: true,
        launch: {
            kind: 'package',
            package: '@agentclientprotocol/claude-agent-acp@0.115.1',
            pathEnv: 'CLAUDE_CODE_EXECUTABLE',
        },
        // ACP v2: background commands, sub-agents and workflows are told as `state_update`s, and the agent's own turns come on the same session.
        protocol: 'v2',
        compact: '/compact',
        // Anthropic keeps a cached prompt for an hour (the owner's figure of 2026-11-28).
        promptCacheTtlMs: 60 * 60_000,
        // A coding plan or an own endpoint is these two variables (the GLM plan's address as the example).
        envExample: 'ANTHROPIC_BASE_URL=https://api.z.ai/api/anthropic\nANTHROPIC_AUTH_TOKEN=your-key',
        // Forks at an exact assistant message, inclusive. Checked through the daemon with 0.115.1 on 2026-12-10;
        // rerun the procedure in https://github.com/reforma-ai/clowdy/blob/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/message-actions/research/real-checks.md on every pin change.
        fork: true,
        // Sub-agents are a feature, this only caps hidden fan-out. The rest of what a run does not do by default (claude.ai
        // connectors, the agent's own memory) is a setting below, off until the person turns it on. Without the last variable
        // Claude Code reads no CLAUDE.md in the project's other folders, which reach it as additional directories. `CLAUDE_CODE_THINKING_DISPLAY` is what
        // makes the adapter send the agent's thoughts: recent models omit the text of their thinking unless it is asked for summarized (checked through the
        // daemon on 2026-11-21 against the pin: without it no `agent_thought_chunk` arrives, with it one thought comes before each step). The person may
        // set it to `omitted` in the agent's `env` to see none.
        env: {
            CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH: '3',
            CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS: '20',
            CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD: '1',
            CLAUDE_CODE_THINKING_DISPLAY: 'summarized',
        },
        settings: [
            {
                id: 'memory',
                label: 'Memory',
                labelMessage: { key: 'daemon_provider_memory' },
                descriptionMessage: { key: 'daemon_claude_memory_desc' },
                description: 'Let Claude Code read and write its own auto-memory in your runs',
                default: false,
                effect: on => ({ env: { CLAUDE_CODE_DISABLE_AUTO_MEMORY: on ? null : '1' } }),
            },
            {
                id: 'connectors',
                label: 'claude.ai connectors',
                labelMessage: { key: 'daemon_claude_connectors' },
                descriptionMessage: { key: 'daemon_claude_connectors_desc' },
                description: 'Load the connectors set up on claude.ai (Drive, Docs and the like) into every run',
                default: false,
                effect: on => ({ env: { ENABLE_CLAUDEAI_MCP_SERVERS: on ? null : 'false' } }),
            },
            {
                id: 'chrome',
                label: 'Claude Code Chrome integration',
                labelMessage: { key: 'daemon_claude_chrome' },
                descriptionMessage: { key: 'daemon_claude_chrome_desc' },
                description:
                    'Allow Claude Code to use its Chrome integration when enabled in Claude Code. Changes apply when a new session starts.',
                default: true,
                effect: on => (on ? {} : { providerData: { extraArgs: { 'no-chrome': null } } }),
            },
            {
                id: 'nativeWorkflows',
                label: 'Native workflows',
                labelMessage: { key: 'daemon_claude_native_workflows' },
                descriptionMessage: { key: 'daemon_claude_native_workflows_desc' },
                description: 'Allow Claude Code to start native workflows within a run',
                default: false,
                effect: on => (on ? {} : { providerData: { disallowedTools: ['Workflow'] } }),
            },
            {
                id: 'subagents',
                label: 'Enable sub-agents',
                labelMessage: { key: 'daemon_provider_enable_subagents' },
                descriptionMessage: { key: 'daemon_claude_subagents_desc' },
                description: 'Let Claude Code start sub-agents inside a run. Off hides native sub-agent tools.',
                default: true,
                effect: on => (on ? {} : { providerData: { disallowedTools: ['Agent', 'Task', 'ListAgents'] } }),
            },
            {
                // Stated both ways: Claude Code reads `0` as off (`artifact_env_off`), and a variable the person's own shell sets does not turn it on in a run that has it off.
                id: 'artifacts',
                label: 'Claude Artifacts',
                labelMessage: { key: 'daemon_claude_artifacts' },
                descriptionMessage: { key: 'daemon_claude_artifacts_desc' },
                description:
                    'Let Claude Code publish pages such as reports and dashboards to your claude.ai account. They stay private until you share them, and Claude can publish without asking. Needs a claude.ai login on this machine.',
                default: false,
                effect: on => ({ env: { CLAUDE_CODE_ARTIFACT: on ? '1' : '0' } }),
            },
            commitMessageSetting('Claude Code'),
            {
                ...GIT_ATTRIBUTION_SETTING,
                description:
                    'Allow Claude Code to add its signature to commits and pull requests. Claude Code picks up this setting when a session starts.',
                descriptionMessage: { key: 'daemon_claude_git_attribution_desc' },
                effect: on => (on ? {} : { providerData: { disableGitAttribution: true } }),
            },
            {
                id: 'promptSuggestions',
                label: 'Suggest next messages',
                labelMessage: { key: 'daemon_6e970fb33fb5' },
                descriptionMessage: { key: 'daemon_claude_prompt_suggestions_desc' },
                description: 'Let Claude Code predict your next message using its native suggestions',
                default: true,
                effect: on => ({ env: { CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: on ? null : 'false' } }),
            },
        ],
        // Overrides a window saved with `/autocompact` or in the person's settings. 2.1.358 on Opus 5.6 answered `/context` with a 450k window for 450000 (2026-12-29).
        contextLimit: {
            default: 500_000,
            effect: tokens => ({ env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(tokens) } }),
        },
        login: 'claude auth login',
        // Hide tools that need a terminal; native workflows have their own setting.
        sessionMeta: { claudeCode: { options: { disallowedTools: ['AskUserQuestion', 'ExitPlanMode'] } } },
        // A delegated role's denial of Claude Code's own tools (`CLAUDE_NATIVE_TOOL_CATEGORIES`), joined to `disallowedTools` as the settings are: the pinned
        // adapter passes `_meta.claudeCode.options.disallowedTools` to the SDK's `query` on new, resumed and forked sessions (`dist/v2/agent.js`), and the
        // SDK removes those tools from the session "even if they would otherwise be allowed" (`sdk.d.ts`). Read, not run live, on 2026-12-06.
        denyNativeTools: (meta, tools) =>
            foldToolRules([{ providerData: { disallowedTools: [...tools] } }], meta).sessionMeta ?? {},
        roleContext: claudeRoleContext,
    },
    ...claudeAccount,
    models: claudeModels,
    // The modes of `claude-agent-acp@0.107.0` (`session-mode.js`). `plan` is a way of working, not a permission, and stays out. `auto` is offered unless the
    // account or the model cannot use it; a start on one it does not offer is logged and left to the agent.
    permissions: modePermissions([
        {
            id: 'ask',
            mode: 'default',
            description: 'Asks before every edit and command',
            descriptionMessage: { key: 'daemon_claude_permission_ask' },
            effect: CLOWDY_COMMAND,
        },
        {
            id: 'accept-edits',
            mode: 'acceptEdits',
            description: 'Applies file edits, asks before commands and anything else',
            descriptionMessage: { key: 'daemon_claude_permission_edits' },
            effect: CLOWDY_COMMAND,
        },
        {
            id: 'auto',
            mode: 'auto',
            description: 'Approves what its own check finds safe, asks about the rest',
            descriptionMessage: { key: 'daemon_claude_permission_auto' },
            effect: CLOWDY_COMMAND,
        },
        {
            id: 'full',
            mode: 'bypassPermissions',
            description: 'Never asks, edits any file and runs any command',
            descriptionMessage: { key: 'daemon_claude_permission_full' },
            effect: fullAccessEffect(),
        },
    ]),
};

function foldToolRules(effects: readonly SettingEffect[], meta: Record<string, unknown> | undefined) {
    const rules = effects.map(
        effect =>
            effect.providerData as
                | {
                      allowedTools?: string[];
                      disallowedTools?: string[];
                      extraArgs?: Record<string, string | null>;
                      disableGitAttribution?: boolean;
                  }
                | undefined
    );
    const allowedTools = rules.flatMap(rule => rule?.allowedTools ?? []);
    const disallowedTools = rules.flatMap(rule => rule?.disallowedTools ?? []);
    const extraArgs = Object.assign({}, ...rules.map(rule => rule?.extraArgs ?? {}));
    const disableGitAttribution = rules.some(rule => rule?.disableGitAttribution);
    if (!allowedTools.length && !disallowedTools.length && !Object.keys(extraArgs).length && !disableGitAttribution)
        return { sessionMeta: meta };
    const record = (value: unknown): value is Record<string, unknown> =>
        typeof value === 'object' && value !== null && !Array.isArray(value);
    const claudeCode = record(meta?.claudeCode) ? meta.claudeCode : {};
    const options = record(claudeCode.options) ? claudeCode.options : {};
    const union = (key: 'allowedTools' | 'disallowedTools', extra: string[]) =>
        extra.length ? { [key]: [...new Set([...(Array.isArray(options[key]) ? options[key] : []), ...extra])] } : {};
    return {
        sessionMeta: {
            ...meta,
            claudeCode: {
                ...claudeCode,
                options: {
                    ...options,
                    ...(Object.keys(extraArgs).length && {
                        extraArgs: { ...(record(options.extraArgs) ? options.extraArgs : {}), ...extraArgs },
                    }),
                    ...(disableGitAttribution && {
                        settings: {
                            ...(record(options.settings) ? options.settings : {}),
                            attribution: { commit: '', pr: '' },
                        },
                    }),
                    ...union('disallowedTools', disallowedTools),
                    ...union('allowedTools', allowedTools),
                },
            },
        },
    };
}
