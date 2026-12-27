import { existsSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { getProject, listProjects } from '../db/projects';
import { notFound } from '../errors';
import { FolderWatchers } from '../skills/watch';
import { McpAuthStore, normalizeMcpUrl } from './authStore';
import { hasStaticAuthorizationHeader, McpOAuthManager } from './oauth';
import { ensureProviderConfigFile, listProviderConfigs } from './providerConfigs';
import { McpProxy } from './proxy';
import { FOLDER_MCP_RELATIVE_PATH, McpSettings, normalizeServer, readFolderMcpServers } from './settings';

import type {
    McpAuthResult,
    McpCatalog,
    McpOAuthFinishInput,
    McpOAuthSignOutInput,
    McpOAuthStartInput,
    McpOAuthStartResult,
    McpProbeInput,
    McpServerConfig,
    McpServerEntry,
    McpServerInput,
    Project,
} from '@clowdy/protocol';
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

export interface McpServiceOptions {
    fetchFn?: typeof fetch;
    autoProbe?: boolean;
}

/** Manages Clowdy-configured MCP servers (`~/.clowdy/.mcp.json` + `<folder>/.clowdy/.mcp.json`), OAuth, and proxy routing. */
export class McpService {
    private readonly settings: McpSettings;
    private readonly authStore: McpAuthStore;
    private readonly oauth: McpOAuthManager;
    private readonly proxy: McpProxy;
    private readonly autoProbe: boolean;
    private readonly watchers = new FolderWatchers(150);
    private stopped = false;
    private globalSignature?: string;
    private projectSignatures = new Map<string, string>();

    constructor(
        private readonly store: Store,
        private readonly config: Config,
        private readonly agents: AgentRegistry,
        private readonly env: Readonly<Record<string, string | undefined>> = process.env,
        private readonly platform: NodeJS.Platform = process.platform,
        options: McpServiceOptions = {}
    ) {
        const configDir = config.configDir ?? config.dataDir;
        this.settings = new McpSettings(configDir);
        this.authStore = new McpAuthStore(configDir);
        this.oauth = new McpOAuthManager(this.authStore, options.fetchFn, (_serverId, projectId) =>
            this.announce(projectId)
        );
        this.proxy = new McpProxy(this.oauth, options.fetchFn);
        this.autoProbe = options.autoProbe ?? true;
    }

    get proxyPort(): number | undefined {
        return this.proxy.port;
    }

    /** Starts watching `~/.clowdy/.mcp.json` and Space `.clowdy/.mcp.json` folders for external edits. */
    watchFolders(projects: readonly Project[]): void {
        this.watchGlobal();
        for (const project of projects) {
            this.watchProject(project);
        }
    }

    stop(): void {
        this.stopped = true;
        this.watchers.stop();
        this.proxy.stop();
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

        const rawServers = [...listed.servers, ...folderMcp.entries];
        const servers = rawServers.map(server => {
            if (
                this.autoProbe &&
                server.enabled &&
                server.transport === 'http' &&
                server.url &&
                !hasStaticAuthorizationHeader(server.headers) &&
                !this.oauth.authStateFor(server)
            ) {
                void this.oauth.probeServer(server, project?.id);
            }
            const auth = this.oauth.authStateFor(server);
            return auth ? { ...server, auth } : server;
        });

        return {
            servers,
            inheritedCount: listed.inheritedCount,
            providerConfigs,
            warnings: [...listed.warnings, ...folderMcp.warnings],
            configPath: this.settings.file,
        };
    }

    /**
     * Enabled Global servers merged with enabled `<folder>/.clowdy/.mcp.json` and Space UI servers.
     * Space `.clowdy/.mcp.json` overrides Global by name, and Space UI overrides both.
     * OAuth-authorized HTTP servers are rewritten to route through the daemon's local refreshing reverse-proxy.
     */
    serversForProject(
        projectOrId: Project | string,
        activeWorktree?: { folderId?: string; path: string }
    ): McpServerConfig[] {
        const servers =
            typeof projectOrId === 'string'
                ? this.settings.enabledForProject(projectOrId)
                : this.settings.enabledForProject(
                      projectOrId.id,
                      readFolderMcpServers(projectOrId, activeWorktree).entries
                  );

        return servers.map(server =>
            this.oauth.hasAuthorizedTokens(server) ? this.proxy.proxyServer(server) : server
        );
    }

    /** Only a managed entry in the requested scope can be replaced by agent registration. */
    registrationTarget(projectId: string | undefined, input: McpServerInput) {
        const existing = this.settings
            .list(projectId)
            .servers.find(server => server.name.toLowerCase() === input.name.toLowerCase());
        if (!existing) return { existing, identical: false };

        const { scope: _scope, projectId: _projectId, ...config } = existing;
        const requested = normalizeServer({ ...input, name: existing.name }, config.id, config.enabled);
        return {
            existing,
            identical: isDeepStrictEqual(config, requested),
            auth: existing.enabled ? this.oauth.authStateFor(existing)?.status : undefined,
        };
    }

    upsert(projectId: string | undefined, input: McpServerInput): McpServerEntry {
        const previous = input.id
            ? this.settings.list(projectId).servers.find(item => item.id === input.id)
            : undefined;
        const entry = this.settings.upsert(projectId, input);

        if (previous && previous.id !== entry.id) {
            this.oauth.deleteServerAuth(previous.id);
        }
        const prevUrl = previous?.url ? normalizeMcpUrl(previous.url) : undefined;
        const nextUrl = entry.url ? normalizeMcpUrl(entry.url) : undefined;
        const urlChanged = previous ? prevUrl !== nextUrl : false;
        if (entry.transport !== 'http' || hasStaticAuthorizationHeader(entry.headers) || urlChanged) {
            this.oauth.deleteServerAuth(entry.id);
        }

        if (
            this.autoProbe &&
            entry.enabled &&
            entry.transport === 'http' &&
            entry.url &&
            !hasStaticAuthorizationHeader(entry.headers) &&
            !this.oauth.hasAuthorizedTokens(entry)
        ) {
            void this.oauth.probeServer(entry, projectId);
        }

        this.globalSignature = fileSignature(this.settings.file);
        this.announce(projectId);
        const auth = this.oauth.authStateFor(entry);
        return auth ? { ...entry, auth } : entry;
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
        this.oauth.deleteServerAuth(id);
        this.globalSignature = fileSignature(this.settings.file);
        this.announce(projectId);
    }

    async probe(input: McpProbeInput, project?: Project): Promise<McpAuthResult> {
        const server = this.findServer(input.id, project);
        const auth = await this.oauth.probeServer(server, project?.id);
        return { auth };
    }

    async startOAuth(input: McpOAuthStartInput, project?: Project): Promise<McpOAuthStartResult> {
        const server = this.findServer(input.id, project);
        return this.oauth.startOAuth({ server, projectId: project?.id, redirectUri: input.redirectUri });
    }

    async finishOAuth(input: McpOAuthFinishInput): Promise<McpAuthResult> {
        const auth = await this.oauth.finishOAuth(input);
        return { auth };
    }

    signOutOAuth(input: McpOAuthSignOutInput, project?: Project): McpAuthResult {
        const server = this.findServer(input.id, project);
        const auth = this.oauth.signOut(server, project?.id);
        return { auth };
    }

    /** Drops folder watchers for a project whose folders changed without removing its saved Space servers. */
    forgetFolderWatchers(project: Project): void {
        this.projectSignatures.delete(project.id);
        for (const folder of project.folders) {
            this.watchers.unwatch(project.id, join(folder.path, '.clowdy'));
        }
    }

    forgetProject(project: Project): void {
        for (const server of this.settings.list(project.id).servers) {
            this.oauth.deleteServerAuth(server.id);
        }
        for (const server of readFolderMcpServers(project).entries) {
            this.oauth.deleteServerAuth(server.id);
        }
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

    private findServer(id: string, project?: Project): McpServerEntry {
        const listed = this.settings.list(project?.id);
        const folderEntries = project ? readFolderMcpServers(project).entries : [];
        const match = [...listed.servers, ...folderEntries].find(item => item.id === id);
        if (!match) {
            throw notFound('MCP server', id);
        }
        return match;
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
        if (this.stopped) return;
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
