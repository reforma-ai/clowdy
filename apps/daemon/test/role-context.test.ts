import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { withRoleContext } from '../src/engine/acp/session';
import { claude } from '../src/providers/claude';
import { codex } from '../src/providers/codex';
import { codexConfigServers } from '../src/providers/codex/roleContext';
import { roleContextFor } from '../src/runs/driver';

import type { ResolvedAgent } from '../src/engine/acp/registry';

const homes: string[] = [];
afterEach(() => {
    for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

/** A Codex home whose `config.toml` holds `text`. */
function codexHome(text?: string): string {
    const home = mkdtempSync(join(tmpdir(), 'clowdy-codex-home-'));
    homes.push(home);
    if (text !== undefined) writeFileSync(join(home, 'config.toml'), text);
    return home;
}

const CONFIG = `
model = "gpt-5"
[mcp_servers.docs]
command = "docs-server"
[mcp_servers.search]
url = "https://example.test/mcp"
[mcp_servers.clowdy]
command = "own"
[mcp_servers."has.dot"]
command = "x"
[mcp_servers.search.env]
TOKEN = "secret"
`;

function agentOf(id: 'codex' | 'claude', env: Record<string, string> = {}): ResolvedAgent {
    const spec = id === 'codex' ? codex.spec : claude.spec;
    return {
        id,
        name: spec.name,
        program: id,
        command: id,
        args: [],
        env,
        protocol: 'v2',
        ...(spec.sessionMeta && { sessionMeta: spec.sessionMeta }),
        ...(spec.roleContext && { roleContext: spec.roleContext }),
        permission: { preset: 'ask', answer: 'ask' },
    };
}

describe('role context choices', () => {
    test("Codex reads the servers of the person's config file, by name only", () => {
        expect(codexConfigServers({ CODEX_HOME: codexHome(CONFIG) })).toEqual(['clowdy', 'docs', 'search']);
        expect(codexConfigServers({ CODEX_HOME: codexHome() })).toEqual([]);
        expect(codexConfigServers({ CODEX_HOME: codexHome('model = "x"') })).toEqual([]);
        expect(() => codexConfigServers({ CODEX_HOME: codexHome('[mcp_servers.docs') })).toThrow();
        const home = mkdtempSync(join(tmpdir(), 'clowdy-home-'));
        homes.push(home);
        mkdirSync(join(home, '.codex'));
        writeFileSync(join(home, '.codex', 'config.toml'), CONFIG);
        expect(codexConfigServers({ HOME: home })).toEqual(['clowdy', 'docs', 'search']);
    });

    test('Codex gets its choices in CODEX_CONFIG on top of what is already there, and turns off only configured servers it does not keep', () => {
        const home = codexHome(CONFIG);
        const existing = {
            'features.memories': false,
            'skills.config': [{ name: 'x', enabled: false }],
            'mcp_servers.docs.startup_timeout_sec': 5,
            sandbox_mode: 'read-only',
        };
        const result = withRoleContext(
            agentOf('codex', { CODEX_CONFIG: JSON.stringify(existing) }),
            { agent: 'codex', context: { skillCatalog: false, mcpServers: ['search'] } },
            { CODEX_HOME: home }
        );
        if (!('agent' in result)) throw new Error(result.refused);
        expect(JSON.parse(result.agent.env.CODEX_CONFIG!)).toEqual({
            'features.memories': false,
            sandbox_mode: 'read-only',
            skills: { config: [{ name: 'x', enabled: false }], include_instructions: false },
            // The runtime's own server name is never turned off, even when the person's file has one of that name.
            mcp_servers: { docs: { startup_timeout_sec: 5, enabled: false } },
        });

        // The person's own variable, when the agent's environment does not set one, is what the choices go on top of.
        const inherited = withRoleContext(
            agentOf('codex'),
            { agent: 'codex', context: { mcpServers: ['docs', 'search'] } },
            { CODEX_HOME: home, CODEX_CONFIG: '{"model":"o3"}' }
        );
        if (!('agent' in inherited)) throw new Error(inherited.refused);
        expect(JSON.parse(inherited.agent.env.CODEX_CONFIG!)).toEqual({ model: 'o3' });

        // A selection that keeps none turns off every server of the file.
        const none = withRoleContext(
            agentOf('codex'),
            { agent: 'codex', context: { mcpServers: [] } },
            { CODEX_HOME: home }
        );
        if (!('agent' in none)) throw new Error(none.refused);
        expect(JSON.parse(none.agent.env.CODEX_CONFIG!)).toEqual({
            mcp_servers: { docs: { enabled: false }, search: { enabled: false } },
        });
    });

    test('Codex refuses rather than starting without the choices when it cannot carry them', () => {
        const refusedFor = (env: Record<string, string>, agentEnv: Record<string, string> = {}) => {
            const result = withRoleContext(
                agentOf('codex', agentEnv),
                { agent: 'codex', context: { mcpServers: ['docs'] } },
                env
            );
            return 'refused' in result ? result.refused : undefined;
        };
        expect(refusedFor({ CODEX_HOME: codexHome(CONFIG) }, { CODEX_CONFIG: '[1]' })).toContain(
            'CODEX_CONFIG is not a JSON object'
        );
        expect(refusedFor({ CODEX_HOME: codexHome('[mcp_servers.docs') })).toContain('config.toml cannot be read');
    });

    test('Claude Code gets strict MCP and an empty skill list in its SDK options, beside what the settings put there', () => {
        const result = withRoleContext(
            agentOf('claude'),
            { agent: 'claude', context: { skillCatalog: false, mcpServers: [] } },
            {}
        );
        if (!('agent' in result)) throw new Error(result.refused);
        expect(result.agent.sessionMeta).toEqual({
            claudeCode: {
                options: {
                    disallowedTools: ['AskUserQuestion', 'ExitPlanMode'],
                    skills: [],
                    strictMcpConfig: true,
                },
            },
        });
        expect(result.agent.env).toEqual({});
    });

    test('a choice is refused for another agent, for a part the agent cannot apply, and for an agent without support', () => {
        const refused = (
            agent: ResolvedAgent,
            context: { skillCatalog?: false; mcpServers?: string[] },
            id = agent.id
        ) => {
            const result = withRoleContext(agent, { agent: id, context }, {});
            return 'refused' in result ? result.refused : undefined;
        };
        expect(refused(agentOf('claude'), { mcpServers: [] }, 'codex')).toContain('cannot apply the context choices');
        expect(refused(agentOf('claude'), { mcpServers: ['docs'] })).toContain('keep only some of its MCP servers');
        const { roleContext: _none, ...plain } = agentOf('claude');
        expect(refused(plain, { skillCatalog: false })).toContain('cannot apply the context choices');
        const noSkills = { ...agentOf('claude'), roleContext: { ...claude.spec.roleContext!, skillCatalog: false } };
        expect(refused(noSkills, { skillCatalog: false })).toContain('leave its skill list out');
        // No choice leaves the agent as it is.
        const agent = agentOf('claude');
        expect(withRoleContext(agent, undefined, {})).toEqual({ agent });
        expect(withRoleContext(agent, { agent: 'codex', context: {} }, {})).toEqual({ agent });
    });

    test("a run takes the role's policy and the legacy choice of its own agent from the chat's snapshot", () => {
        const context = { codex: { skillCatalog: false, mcpServers: ['a'] }, claude: { mcpServers: [] } };
        expect(roleContextFor('codex', context, undefined)).toEqual({
            agent: 'codex',
            context: { skillCatalog: false, mcpServers: ['a'] },
        });
        expect(roleContextFor('claude', context, undefined)).toEqual({ agent: 'claude', context: { mcpServers: [] } });
        expect(roleContextFor('fake', context, undefined)).toBeUndefined();
        expect(roleContextFor('codex', { codex: { skillCatalog: true } }, undefined)).toBeUndefined();
        expect(roleContextFor('codex', undefined, undefined)).toBeUndefined();
        expect(roleContextFor('codex', undefined, { skillCatalog: true, mcpServers: true })).toBeUndefined();
        // The policy reaches every agent, whichever the run is on, beside that agent's legacy choice.
        expect(roleContextFor('fake', context, { mcpServers: false })).toEqual({
            agent: 'fake',
            policy: { mcpServers: false },
        });
        expect(roleContextFor('codex', context, { skillCatalog: false })).toEqual({
            agent: 'codex',
            context: { skillCatalog: false, mcpServers: ['a'] },
            policy: { skillCatalog: false },
        });
    });

    test('the policy applies on every agent that supports it and leaves the others as they are', () => {
        const policy = { skillCatalog: false, mcpServers: false } as const;
        const home = codexHome(CONFIG);
        const codexResult = withRoleContext(agentOf('codex'), { agent: 'codex', policy }, { CODEX_HOME: home });
        if (!('agent' in codexResult)) throw new Error(codexResult.refused);
        expect(JSON.parse(codexResult.agent.env.CODEX_CONFIG!)).toEqual({
            skills: { include_instructions: false },
            mcp_servers: { docs: { enabled: false }, search: { enabled: false } },
        });

        const claudeResult = withRoleContext(agentOf('claude'), { agent: 'claude', policy }, {});
        if (!('agent' in claudeResult)) throw new Error(claudeResult.refused);
        expect(claudeResult.agent.sessionMeta).toMatchObject({
            claudeCode: { options: { skills: [], strictMcpConfig: true } },
        });

        // An agent without support keeps its usual context and its turn starts.
        const { roleContext: _none, ...plain } = agentOf('claude');
        expect(withRoleContext(plain, { agent: 'claude', policy }, {})).toEqual({ agent: plain });
        // An agent that supports only one part gets that part.
        const skillsOnly = {
            ...agentOf('claude'),
            roleContext: { ...claude.spec.roleContext!, mcpServers: undefined },
        };
        const partial = withRoleContext(skillsOnly, { agent: 'claude', policy }, {});
        if (!('agent' in partial)) throw new Error(partial.refused);
        expect(partial.agent.sessionMeta).toMatchObject({ claudeCode: { options: { skills: [] } } });
        expect(JSON.stringify(partial.agent.sessionMeta)).not.toContain('strictMcpConfig');
    });

    test('leaving the optional servers out overrides a legacy selection that kept some', () => {
        const result = withRoleContext(
            agentOf('codex'),
            { agent: 'codex', context: { mcpServers: ['docs'] }, policy: { mcpServers: false } },
            { CODEX_HOME: codexHome(CONFIG) }
        );
        if (!('agent' in result)) throw new Error(result.refused);
        expect(JSON.parse(result.agent.env.CODEX_CONFIG!)).toEqual({
            mcp_servers: { docs: { enabled: false }, search: { enabled: false } },
        });
    });
});
