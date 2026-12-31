import { createFixtureData } from '@clowdy/app/daemon/fixtureData';

import { DAY, HOUR, MINUTE, NOW } from './build';

import type { AgentInfo, AgentModel, AgentModels } from '@clowdy/protocol';

type UsageWindow = [label: string, usedPercent: number, resetsIn: number];

const EMAIL = 'alex@northwind.example';
const EFFORTS = ['low', 'medium', 'high', 'max'];

const base = createFixtureData();

const usage = (id: string, windows: UsageWindow[]): AgentInfo['usage'] => ({
    state: 'ok',
    fetchedAt: NOW,
    windows: windows.map(([label, usedPercent, resetsIn], index) => ({
        // Claude's own ids tell the meter which window is the short one.
        id: id === 'claude' ? (['session', 'weekly'][index] ?? `weekly:${label}`) : `${id}:${index}`,
        label,
        usedPercent,
        resetsAt: NOW + resetsIn,
    })),
});

/** An agent the fixture has no sample of: it has what a standard ACP client has. */
function acpAgent(id: string, name: string, version: string): AgentInfo {
    const sample = base.agents.find(agent => agent.id === 'cursor')!;

    return {
        ...sample,
        id,
        name,
        version,
        path: `/Users/alex/.local/bin/${id}`,
        launch: `${id} acp`,
        login: `${id} login`,
        gitTextPriority: 3,
        imageGeneration: undefined,
    };
}

interface Account {
    plan?: string;
    windows?: UsageWindow[];
}

/** The agents of a device, each with its account there. */
export function agentsOf(home: string, accounts: Record<string, Account>): AgentInfo[] {
    const known = [
        ...base.agents,
        acpAgent('antigravity', 'Antigravity', '1.12.4'),
        acpAgent('grok', 'Grok Build', '0.9.31'),
        acpAgent('opencode', 'OpenCode', '1.4.7'),
    ];

    return Object.entries(accounts).map(([id, { plan, windows }]) => {
        const agent = known.find(candidate => candidate.id === id)!;

        return {
            ...agent,
            path: agent.path?.replace(/^\/Users\/(dev|alex)/, home),
            signIn: {
                status: 'signed-in' as const,
                account: { email: EMAIL, method: 'subscription' as const, ...(plan && { plan }) },
                checkedAt: NOW,
            },
            usage: windows ? usage(id, windows) : undefined,
            // The line about an expired prompt cache is for a person who counts tokens.
            promptCacheTtlMs: undefined,
        };
    });
}

const model = (id: string, name: string, description: string, rest: Partial<AgentModel> = {}): AgentModel => ({
    id,
    name,
    description,
    efforts: EFFORTS,
    ...rest,
});

const listed = (...models: AgentModel[]): AgentModels => ({ state: 'ok', fetchedAt: NOW, models });

const claude = structuredClone(base.agentModels.claude!);

if (claude.state === 'ok')
    for (const entry of claude.models) {
        // The fixture's models are a release behind.
        entry.name = entry.name.replace(/^(Opus|Sonnet) 5\.5$/, '$1 5.6');
        entry.resolvedId = entry.resolvedId?.replace(/^claude-(opus|sonnet)-5-5$/, 'claude-$1-5-6');
    }

export const MODELS: Record<string, AgentModels> = {
    ...base.agentModels,
    claude,
    antigravity: listed(
        model('gemini-pro', 'Gemini Pro', 'Google’s model for complex work', { isDefault: true }),
        model('gemini-flash', 'Gemini Flash', 'Fast answers for everyday tasks')
    ),
    grok: listed(model('grok-code', 'Grok Code', 'Built for coding agents', { isDefault: true })),
    opencode: listed(
        model('glm', 'GLM', 'Open model for coding', { isDefault: true }),
        model('qwen-coder', 'Qwen Coder', 'Open model, runs on your own server')
    ),
};

export const COMPUTER_AGENTS = agentsOf('/Users/alex', {
    claude: {
        plan: 'Max',
        windows: [
            ['Session', 42, 2 * HOUR + 18 * MINUTE],
            ['Week', 31, 4 * DAY],
            ['Fable', 12, 4 * DAY],
        ],
    },
    codex: {
        plan: 'Pro',
        windows: [
            ['Session', 18, 3 * HOUR + 54 * MINUTE],
            ['Week', 64, 2 * DAY + 5 * HOUR],
        ],
    },
    cursor: { plan: 'Pro+', windows: [['Plan usage', 37, 12 * DAY]] },
    antigravity: {
        plan: 'Pro',
        windows: [
            ['Session', 91, 47 * MINUTE],
            ['Week', 58, 3 * DAY],
        ],
    },
    grok: { plan: 'SuperGrok', windows: [['Week', 8, 5 * DAY]] },
    opencode: {},
});

export const SERVER_AGENTS = agentsOf('/home/deploy', {
    claude: {
        plan: 'Team',
        windows: [
            ['Session', 12, 4 * HOUR],
            ['Week', 9, 5 * DAY],
        ],
    },
    codex: {
        plan: 'Business',
        windows: [
            ['Session', 55, HOUR + 20 * MINUTE],
            ['Week', 47, 3 * DAY],
        ],
    },
    grok: { plan: 'SuperGrok', windows: [['Week', 8, 5 * DAY]] },
});

export const MINI_AGENTS = agentsOf('/Users/build', {
    claude: {
        plan: 'Team',
        windows: [
            ['Session', 3, 4 * HOUR + 40 * MINUTE],
            ['Week', 9, 5 * DAY],
        ],
    },
    opencode: {},
});
