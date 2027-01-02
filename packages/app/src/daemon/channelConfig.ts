import { BACKEND_PROTOCOL_VERSION, PROTOCOL_HEADER, PROTOCOL_VERSION } from '@clowdy/protocol';

export interface TransportCapabilities {
    /** Default clone previews scoped to the Space on the selected device. */
    spaceCloneTarget?: boolean;
    spaceFolderReset?: boolean;
    deviceTools?: boolean;
    /** A relay advertises key rotation. A direct device advertises it on the displayed key. */
    sshKeyRotation?: boolean;
    /** A relay can read and write the device's agent isolation policy. */
    agentIsolation?: boolean;
    deviceBrowserTabs?: boolean;
    /** Exact hosted target resolution; absent until an authenticated provider is enabled */
    hostedBrowserTargets?: boolean;
    /** Explicit hosted-browser-stream operation advertisement; absent means HTTP polling */
    hostedBrowserStream?: boolean;
    /** Owner-only download of files in allowed folders outside the project (`GET /v1/projects/:id/path/file`). */
    pathFile?: boolean;
    /** Opens project files through a confined loopback preview listener. */
    filePreview?: boolean;
    /** The relay on the way takes `chat.retrySetup`. */
    setupRetry?: boolean;
    /** The relay on the way takes `settings.setRunConcurrency`. */
    runConcurrencySettings?: boolean;
    /** The device accepts `chat.dismissCi`. A result token also advertises support on a direct connection. */
    ciDismiss?: boolean;
    /** The connection can save a managed stash without switching branches. */
    gitStashSave?: boolean;
    gitStashSelection?: boolean;
    localFilesystem: boolean;
    localClientTrust: boolean;
    healthRequiresAuth: boolean;
    protocolHeader: string;
    protocolVersion: number;
}

export interface ChannelConfig {
    kind: 'local' | 'desktop-proxy' | 'cloud-web';
    capabilities: TransportCapabilities;
}

/** Normalize legacy options at the boundary; request code only uses capabilities. */
export function resolveChannelConfig(options: {
    channel?: ChannelConfig;
    isLocal?: boolean;
    backendTunnel?: boolean;
}): ChannelConfig {
    if (options.channel) return options.channel;
    const kind = options.backendTunnel ? 'cloud-web' : options.isLocal === false ? 'desktop-proxy' : 'local';
    return {
        kind,
        capabilities: {
            localFilesystem: kind === 'local',
            localClientTrust: kind === 'local',
            healthRequiresAuth: kind !== 'local',
            protocolHeader: kind === 'cloud-web' ? 'x-clowdy-backend-protocol' : PROTOCOL_HEADER,
            protocolVersion: kind === 'cloud-web' ? BACKEND_PROTOCOL_VERSION : PROTOCOL_VERSION,
        },
    };
}
