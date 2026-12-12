import { listProjects } from '../db/projects';
import { ensureProviderConfigFile, listProviderConfigs } from './providerConfigs';
import { McpSettings } from './settings';

import type { McpCatalog, McpServerConfig, McpServerEntry, McpServerInput, Project } from '@clowdy/protocol';
import type { Config } from '../config';
import type { AgentRegistry } from '../engine/acp/registry';
import type { Store } from '../store';

/** Manages Clowdy-configured MCP servers (global and per-Space) and provider config file discovery. */
export class McpService {
    private readonly settings: McpSettings;

    constructor(
        private readonly store: Store,
        private readonly config: Config,
        private readonly agents: AgentRegistry,
        private readonly env: Readonly<Record<string, string | undefined>> = process.env,
        private readonly platform: NodeJS.Platform = process.platform
    ) {
        this.settings = new McpSettings(config.dataDir);
    }

    /** Catalog shown in Settings > MCPs for global scope or one Space (`project`). */
    async catalog(project?: Project): Promise<McpCatalog> {
        const listed = this.settings.list(project?.id);
        const agents = await this.agents.list();
        const providerConfigs = listProviderConfigs(agents, {
            project,
            dataDir: this.config.dataDir,
            platform: this.platform,
            env: this.env,
        });

        return {
            servers: listed.servers,
            inheritedCount: listed.inheritedCount,
            providerConfigs,
            warnings: listed.warnings,
        };
    }

    /** Enabled Global servers merged with enabled Space servers for runs inside `projectId`. */
    serversForProject(projectId: string): McpServerConfig[] {
        return this.settings.enabledForProject(projectId);
    }

    upsert(projectId: string | undefined, input: McpServerInput): McpServerEntry {
        const entry = this.settings.upsert(projectId, input);
        this.announce(projectId);
        return entry;
    }

    setEnabled(id: string, projectId: string | undefined, enabled: boolean): boolean {
        const changed = this.settings.setEnabled(id, projectId, enabled);
        if (changed) this.announce(projectId);
        return changed;
    }

    remove(id: string, projectId: string | undefined): void {
        this.settings.remove(id, projectId);
        this.announce(projectId);
    }

    forgetProject(project: Project): void {
        this.settings.removeProject(project.id);
    }

    async ensureProviderConfig(input: {
        providerId: string;
        project?: Project;
        folderId?: string;
    }): Promise<{ path: string }> {
        const agents = await this.agents.list();
        return ensureProviderConfigFile(agents, {
            providerId: input.providerId,
            project: input.project,
            folderId: input.folderId,
            dataDir: this.config.dataDir,
            platform: this.platform,
            env: this.env,
        });
    }

    private announce(projectId: string | undefined): void {
        this.store.tx(() => {
            if (projectId) {
                this.store.emit(projectId, { type: 'mcp.changed' });
                return;
            }
            for (const { id } of listProjects(this.store.db)) {
                this.store.emit(id, { type: 'mcp.changed' });
            }
        });
    }
}
