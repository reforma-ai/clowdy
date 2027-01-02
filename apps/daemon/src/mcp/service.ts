import { existsSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { actorKey, assertMachineOwner, assertProjectAccess, LOCAL_OWNER_ACTOR } from '../actor';
import { fetchSharedMcpCatalog, fetchSharedMcpRuntime } from '../backend/worker/mcp';
import { getProject, listProjects } from '../db/projects';
import { invalid, notFound, unauthorized } from '../errors';
import { FolderWatchers } from '../skills/watch';
import { McpAuthStore, normalizeMcpUrl } from './authStore';
import { hasStaticAuthorizationHeader, McpOAuthManager } from './oauth';
import { ensureProviderConfigFile, listProviderConfigs } from './providerConfigs';
import { McpProxy } from './proxy';
import { FOLDER_MCP_RELATIVE_PATH, McpSettings, normalizeServer, readFolderMcpServers } from './settings';

import type {
    BackendRuntimeMcpServer,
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
import type { ActorContext } from '../actor';
import type { MemoryExecution } from '../backend/worker/memory';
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

export interface McpAuthorizedEvent {
    serverId: string;
    projectId?: string;
    authOwnerKey: string;
    actor: ActorContext;
    authorizedAt: number;
    continueRunId?: string;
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
    private onAuthorized?: (event: McpAuthorizedEvent) => void;

    constructor(
        private readonly store: Store,
        private readonly config: Config,
        private readonly agents: AgentRegistry,
        private readonly env: Readonly<Record<string, string | undefined>> = process.env,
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

    /** Registers a callback invoked whenever OAuth sign-in succeeds and stores tokens for a server. */
    setOnAuthorized(handler: (event: McpAuthorizedEvent) => void): void {
        this.onAuthorized = handler;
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
    async catalog(project?: Project, actor: ActorContext = LOCAL_OWNER_ACTOR): Promise<McpCatalog> {
        this.assertScope(project, actor);
        this.watchGlobal();
        if (project) this.watchProject(project);

        const listed = actor.owner ? this.settings.list(project?.id) : { servers: [], inheritedCount: 0, warnings: [] };
        const shared = project
            ? await fetchSharedMcpCatalog(this.config.dataDir, project.id, this.executionFor(actor))
            : [];
        const folderMcp = project ? readFolderMcpServers(project) : { entries: [], warnings: [] };
        const agents = actor.owner ? await this.agents.list() : [];
        const providerConfigs = actor.owner
            ? listProviderConfigs(agents, {
                  project,
                  env: this.env,
              })
            : [];

        const rawServers = [...listed.servers, ...shared, ...folderMcp.entries].map(server => {
            if (actor.owner) return server;
            const { sourceFile: _sourceFile, ...entry } = server;
            return entry;
        });
        const authOwnerKey = actorKey(actor);
        const servers = rawServers.map(server => {
            if (
                this.autoProbe &&
                server.enabled &&
                server.transport === 'http' &&
                server.url &&
                !this.hasStaticAuth(server) &&
                !this.oauth.authStateFor(server, authOwnerKey)
            ) {
                void this.oauth.probeServer(server, project?.id, authOwnerKey);
            }
            const auth = this.hasStaticAuth(server) ? undefined : this.oauth.authStateFor(server, authOwnerKey);
            return auth ? { ...server, auth } : server;
        });

        return {
            servers,
            inheritedCount: listed.inheritedCount,
            providerConfigs,
            warnings: actor.owner ? [...listed.warnings, ...folderMcp.warnings] : [],
            configPath: actor.owner ? this.settings.file : undefined,
        };
    }

    /**
     * Enabled servers merged by name: local Global, organization, shared Space, repository, then local Space UI.
     * Members inherit only shared and repository servers. Repository disabled entries suppress lower levels.
     * OAuth-authorized HTTP servers are rewritten to route through the daemon's local refreshing reverse-proxy.
     */
    serversForProject(
        projectOrId: Project | string,
        activeWorktree?: { folderId?: string; path: string },
        sharedServers: readonly BackendRuntimeMcpServer[] = [],
        actor: ActorContext = LOCAL_OWNER_ACTOR
    ): McpServerConfig[] {
        const projectId = typeof projectOrId === 'string' ? projectOrId : projectOrId.id;
        assertProjectAccess(actor, projectId);
        const shared = [
            ...sharedServers.filter(server => server.level === 'organization'),
            ...sharedServers.filter(server => server.level === 'space'),
        ];
        const servers = this.settings.enabledForProject(
            projectId,
            typeof projectOrId === 'string' ? [] : readFolderMcpServers(projectOrId, activeWorktree).entries,
            shared,
            actor.owner
        );
        const authOwnerKey = actorKey(actor);
        return servers.map(server =>
            !('hasStaticAuth' in server && server.hasStaticAuth) &&
            !hasStaticAuthorizationHeader(server.headers) &&
            this.oauth.hasAuthorizedTokens(server, authOwnerKey)
                ? this.proxy.proxyServer(server, authOwnerKey)
                : server
        );
    }

    async serversForProjectAsync(
        project: Project,
        activeWorktree?: { folderId?: string; path: string },
        actor: ActorContext = LOCAL_OWNER_ACTOR,
        execution: MemoryExecution = {}
    ): Promise<McpServerConfig[]> {
        assertProjectAccess(actor, project.id);
        const shared = await fetchSharedMcpRuntime(this.config.dataDir, project.id, {
            ...execution,
            ...this.executionFor(actor),
        });
        return this.serversForProject(project, activeWorktree, shared, actor);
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

    async probe(
        input: McpProbeInput,
        project?: Project,
        actor: ActorContext = LOCAL_OWNER_ACTOR
    ): Promise<McpAuthResult> {
        const server = await this.findServer(input.id, project, actor);
        if (this.hasStaticAuth(server)) return { auth: { status: 'none' } };
        const auth = await this.oauth.probeServer(server, project?.id, actorKey(actor));
        return { auth };
    }

    async startOAuth(
        input: McpOAuthStartInput,
        project?: Project,
        actor: ActorContext = LOCAL_OWNER_ACTOR
    ): Promise<McpOAuthStartResult> {
        const server = await this.findServer(input.id, project, actor);
        if (server.shared && this.hasStaticAuth(server)) throw invalid('This MCP server uses static authorization');
        return this.oauth.startOAuth({
            server,
            projectId: project?.id,
            redirectUri: input.redirectUri,
            authOwnerKey: actorKey(actor),
        });
    }

    async finishOAuth(input: McpOAuthFinishInput, actor: ActorContext = LOCAL_OWNER_ACTOR): Promise<McpAuthResult> {
        const authOwnerKey = actorKey(actor);
        const { auth, serverId, projectId } = await this.oauth.finishOAuthDetailed(input, authOwnerKey);
        if (auth.status === 'authorized') {
            this.onAuthorized?.({
                serverId,
                ...(projectId && { projectId }),
                authOwnerKey,
                actor,
                authorizedAt: auth.checkedAt ?? Date.now(),
                ...(input.continueRunId && { continueRunId: input.continueRunId }),
            });
        }
        return { auth };
    }

    async signOutOAuth(
        input: McpOAuthSignOutInput,
        project?: Project,
        actor: ActorContext = LOCAL_OWNER_ACTOR
    ): Promise<McpAuthResult> {
        const server = await this.findServer(input.id, project, actor);
        const auth = this.oauth.signOut(server, project?.id, actorKey(actor));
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
            configPath: this.settings.file,
            env: this.env,
        });
    }

    private assertScope(project: Project | undefined, actor: ActorContext): void {
        if (project) assertProjectAccess(actor, project.id);
        else assertMachineOwner(actor, 'Only the machine owner can access global MCP servers');
    }

    private executionFor(actor: ActorContext): MemoryExecution {
        if (actor.owner) return {};
        if (!actor.userId || !actor.backendId) throw unauthorized('A backend member identity is required');
        return { ownerUserId: actor.userId, ownerBackendId: actor.backendId };
    }

    private hasStaticAuth(server: McpServerEntry): boolean {
        return (
            hasStaticAuthorizationHeader(server.headers) ||
            Boolean(
                server.shared?.hasBearerToken ||
                    server.shared?.headerNames?.some(name => name.toLowerCase() === 'authorization')
            )
        );
    }

    private async findServer(
        id: string,
        project?: Project,
        actor: ActorContext = LOCAL_OWNER_ACTOR
    ): Promise<McpServerEntry> {
        this.assertScope(project, actor);
        const { servers } = await this.catalog(project, actor);
        const match = servers.find(item => item.id === id);
        if (!match) throw notFound('MCP server', id);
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
