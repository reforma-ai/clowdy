import { commitMessageSetting } from '../../engine/acp/catalog';
import { modePermissions } from '../permissions';
import { pullRequestFrom } from '../pullRequestRecipe';
import { codexAccount } from './account';
import { codexCommitRecipe } from './commitRecipe';
import { codexImages } from './image';
import { codexModels } from './models';
import { codexWithoutQuestions } from './questions';
import { codexRoleContext } from './roleContext';
import { codexTitleRecipe } from './titleRecipe';

import type { Provider } from '../types';

export const codex: Provider = {
    installGuide: 'https://developers.openai.com/codex/cli/',
    wingetPackage: 'OpenAI.Codex',
    // The portable CLI requires the machine-scoped Microsoft VC++ redistributable.
    wingetMachineDependencies: true,
    windowsPrograms: ['codex', 'codex-x86_64-pc-windows-msvc.exe', 'codex-aarch64-pc-windows-msvc.exe'],
    updateGuide: 'https://developers.openai.com/codex/cli/',
    // `codex update` (its `--help`: "Update Codex to the latest version"), for the copy the person installed.
    updater: { args: ['update'] },
    managedNpm: { package: '@openai/codex', binary: 'codex' },
    async latestRelease(fetcher, signal) {
        const response = await fetcher('https://registry.npmjs.org/@openai%2fcodex/latest', { signal });
        if (!response.ok) throw new Error('Cannot read the Codex release');
        const data: unknown = await response.json();
        if (!data || typeof data !== 'object' || !('version' in data) || typeof data.version !== 'string')
            throw new Error('Invalid Codex release');
        return data.version;
    },
    gitTextPriority: 0,
    pullRequest: pullRequestFrom(codexCommitRecipe),
    commitMessage: { kind: 'process', recipe: codexCommitRecipe },
    chatTitle: { kind: 'process', recipe: codexTitleRecipe },
    images: codexImages,
    spec: {
        id: 'codex',
        name: 'Codex',
        runCap: 6,
        ownImages: true,
        foldEffects: effects => {
            const config = Object.assign({}, ...effects.map(effect => effect.providerData ?? {}));
            const env: Record<string, string> = {};
            if (Object.keys(config).length) env.CODEX_CONFIG = JSON.stringify(config);
            return { env };
        },
        programs: ['codex'],
        withoutQuestionTool: codexWithoutQuestions,
        launch: { kind: 'package', package: '@agentclientprotocol/codex-acp@2.13.0', pathEnv: 'CODEX_PATH' },
        // ACP v2: `codex-acp` 2.8.0 reports a command that outlives its call and a sub-agent as `background` (`terminal/cancel` stops a command, `session/cancel`
        // of the child a sub-agent) and takes `_session/steering`, which the v2 layer uses when an agent advertises it (a plain prompt on v2 is held until the
        // turn ends). Codex never starts a turn to report that the work ended, so the runtime sends it a note (`wakesOnBackgroundEnd`). Checked through the
        // daemon on 2.8.0 ("Codex on v2 through the daemon (2.8.0)" in `acp-background-probe.md`, under https://github.com/reforma-ai/clowdy/tree/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/background-work/research).
        protocol: 'v2',
        elicitation: true,
        wakesOnBackgroundEnd: true,
        compact: '/compact',
        // OpenAI keeps a cached prompt for half an hour (the owner's figure of 2026-11-28).
        promptCacheTtlMs: 30 * 60_000,
        // Forks through the turn that contains the exact assistant message. Checked through the daemon with 2.13.0 on 2026-12-10,
        // allowing the previous process to exit before resuming (the existing session-in-use race can otherwise reconstruct the session).
        // Rerun the procedure in `real-checks.md` on every pin change; turn the flag off if the exact fork fails.
        fork: true,
        // A delegation role's skill list and MCP server choices (`roleContext.ts`), through the same `CODEX_CONFIG` as the settings below.
        roleContext: codexRoleContext,
        settings: [
            {
                // Codex's memories are a feature that is off until the person turns it on, so "on" has to turn the feature on too; "off" is also stated, so a feature the person turned on in their own Codex does not reach Clowdy's runs.
                id: 'memory',
                label: 'Memory',
                labelMessage: { key: 'daemon_provider_memory' },
                descriptionMessage: { key: 'daemon_codex_memory_desc' },
                description: 'Let Codex recall its memories and save new ones from your runs',
                default: false,
                effect: on => ({
                    providerData: {
                        'features.memories': on,
                        'memories.use_memories': on,
                        'memories.generate_memories': on,
                    },
                }),
            },
            {
                // The keys of Codex 0.145 and newer (the adapter pins 0.166); an older Codex names them differently.
                id: 'subagents',
                label: 'Enable sub-agents',
                labelMessage: { key: 'daemon_provider_enable_subagents' },
                descriptionMessage: { key: 'daemon_codex_subagents_desc' },
                description:
                    'Let Codex start sub-agents inside a run. Off turns them off, so agents delegate through Clowdy only.',
                default: true,
                effect: on =>
                    on ? {} : { providerData: { 'agents.enabled': false, 'features.multi_agent_v2': false } },
            },
            {
                id: 'nativeComputerUse',
                label: 'Use native computer use',
                labelMessage: { key: 'daemon_codex_native_computer_use' },
                description: 'Allow the OpenAI Computer Use plugin in new Codex sessions',
                descriptionMessage: { key: 'daemon_codex_native_computer_use_desc' },
                default: false,
                effect: on => ({
                    providerData: { 'plugins.unified-computer-use@openai-bundled.enabled': on },
                }),
            },
            commitMessageSetting('Codex'),
        ],
        // Codex compacts at 90% of its window at the latest, and its default window (272K on most models) is smaller than most limits, so the window is set to fit the limit.
        // Codex caps it at the model's maximum. 0.180.0 reported a usable window of 475,000 (95% of 500,000) for a limit of 450,000 (2026-12-29).
        contextLimit: {
            default: 'auto',
            effect: tokens => ({
                providerData: {
                    model_context_window: Math.ceil(tokens / 0.9),
                    model_auto_compact_token_limit: tokens,
                },
            }),
        },
        login: 'codex login',
    },
    ...codexAccount,
    models: codexModels,
    // The modes of `codex-acp@2.8.0` (`AgentMode`). Codex's permission profiles come from the person's own config and stay out. Only `agent-full-access` opens the
    // sandbox and the network; the others keep the workspace sandbox with the network off.
    permissions: modePermissions([
        {
            id: 'ask',
            mode: 'read-only',
            description: 'Asks before editing files or using the network',
            descriptionMessage: { key: 'daemon_codex_permission_ask' },
        },
        {
            id: 'accept-edits',
            mode: 'workspace-write',
            description: 'Edits workspace files, asks before going outside them or using the network',
            descriptionMessage: { key: 'daemon_codex_permission_edits' },
        },
        {
            id: 'auto',
            mode: 'agent',
            description: 'Reviews risky actions itself, asks about the rest',
            descriptionMessage: { key: 'daemon_codex_permission_auto' },
        },
        {
            id: 'full',
            mode: 'agent-full-access',
            description: 'No sandbox, never asks',
            descriptionMessage: { key: 'daemon_codex_permission_full' },
        },
    ]),
};
