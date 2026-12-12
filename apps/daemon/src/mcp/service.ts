import { existsSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { getProject, listProjects } from '../db/projects';
import { FolderWatchers } from '../skills/watch';
import { ensureProviderConfigFile, listProviderConfigs } from './providerConfigs';
import { FOLDER_MCP_RELATIVE_PATH, McpSettings, readFolderMcpServers } from './settings';

import type { McpCatalog, McpServerConfig, McpServerEntry, McpServerInput, Project } from '@clowdy/protocol';
import type { Config } from '../config';
import type { AgentRegistry } from '../engine/acp/registry';
import type { Store } from '../store';

function fileSignature(path: string): string {
    if (!existsSync(path)) return 'missing';
    try {
        const stat = statSync(path);
        return `${stat.mtimeMs}:${stat.size}`;
    } catch {
        return 'unreadable';
    }
}

function projectSignature(project: Project): string {
    return project.folders
        .map(folder => `${folder.id}:${fileSignature(join(folder.path, FOLDER_MCP_RELATIVE_PATH))}`)
        .join('|');
}

/** Manages Clowdy-configured MCP servers (`~/.clowdy/.mcp.json` + `<folder>/.clowdy/.mcp.json`) and provider config discovery. */
export class McpService {
    private readonly settings: McpSettings;
    private readonly watchers = new FolderWatchers(150);
    private globalSignature?: string;
    private projectSignatures = new Map<string, string>();

    constructor(
        private readonly store: Store,
        private readonly config: Config,
        private readonly agents: AgentRegistry,
        private readonly env: Readonly<Record<string, string | undefined>> = process.env,
        private readonly platform: NodeJS.Platform = process.platform
    ) {
        this.settings = new McpSettings(config.configDir ?? config.dataDir);
    }

    /** Starts watching `~/.clowdy/.mcp.json` and Space `.clowdy/.mcp.json` folders for external edits. */
    watchFolders(projects: readonly Project[]): void {
        this.watchGlobal();
        for (const project of projects) {
            this.watchProject(project);
        }
    }

    stop(): void {
        this.watchers.stop();
        this.projectSignatures.clear();
    }

    /** Catalog shown in Settings > MCPs for global scope or one Space (`project`). */
    async catalog(project?: Project): Promise<McpCatalog> {
        this.watchGlobal();
        if (project) this.watchProject(project);

        const listed = this.settings.list(project?.id);
        const folderMcp = project ? readFolderMcpServers(project) : { entries: [], warnings: [] };
        const agents = await this.agents.list();
        const providerConfigs = listProviderConfigs(agents, {
            project,
            dataDir: this.config.dataDir,
            platform: this.platform,
            env: this.env,
        });

        return {
            servers: [...listed.servers, ...folderMcp.entries],
            inheritedCount: listed.inheritedCount,
            providerConfigs,
            warnings: [...listed.warnings, ...folderMcp.warnings],
            configPath: this.settings.file,
        };
    }

    /**
     * Enabled Global servers merged with enabled `<folder>/.clowdy/.mcp.json` and Space UI servers.
     * Space `.clowdy/.mcp.json` overrides Global by name, and Space UI overrides both.
     */
    serversForProject(
        projectOrId: Project | string,
        activeWorktree?: { folderId?: string; path: string }
    ): McpServerConfig[] {
        if (typeof projectOrId === 'string') {
            return this.settings.enabledForProject(projectOrId);
        }
        const folderMcp = readFolderMcpServers(projectOrId, activeWorktree);
        return this.settings.enabledForProject(projectOrId.id, folderMcp.entries);
    }

    upsert(projectId: string | undefined, input: McpServerInput): McpServerEntry {
        const entry = this.settings.upsert(projectId, input);
        this.globalSignature = fileSignature(this.settings.file);
        this.announce(projectId);
        return entry;
    }

    setEnabled(id: string, projectId: string | undefined, enabled: boolean): boolean {
        const changed = this.settings.setEnabled(id, projectId, enabled);
        if (changed) {
            this.globalSignature = fileSignature(this.settings.file);
            this.announce(projectId);
        }
        return changed;
    }

    remove(id: string, projectId: string | undefined): void {
        this.settings.remove(id, projectId);
        this.globalSignature = fileSignature(this.settings.file);
        this.announce(projectId);
    }

    /** Drops folder watchers for a project whose folders changed without removing its saved Space servers. */
    forgetFolderWatchers(project: Project): void {
        this.projectSignatures.delete(project.id);
        for (const folder of project.folders) {
            this.watchers.unwatch(project.id, join(folder.path, '.clowdy'));
        }
    }

    forgetProject(project: Project): void {
        this.forgetFolderWatchers(project);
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
            configPath: this.settings.file,
            platform: this.platform,
            env: this.env,
        });
    }

    private watchGlobal(): void {
        if (this.globalSignature === undefined) {
            this.globalSignature = fileSignature(this.settings.file);
        }
        this.watchers.watch('global:mcp', dirname(this.settings.file), () => this.refreshGlobal());
    }

    private watchProject(project: Project): void {
        if (!this.projectSignatures.has(project.id)) {
            this.projectSignatures.set(project.id, projectSignature(project));
        }
        for (const folder of project.folders) {
            this.watchers.watch(project.id, join(folder.path, '.clowdy'), () => this.refreshProject(project.id));
        }
    }

    private refreshGlobal(): void {
        const next = fileSignature(this.settings.file);
        if (next === this.globalSignature) return;
        this.globalSignature = next;
        this.announce(undefined);
    }

    private refreshProject(projectId: string): void {
        const project = getProject(this.store.db, projectId);
        if (!project) return;
        const next = projectSignature(project);
        if (next === this.projectSignatures.get(projectId)) return;
        this.projectSignatures.set(projectId, next);
        this.announce(projectId);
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
