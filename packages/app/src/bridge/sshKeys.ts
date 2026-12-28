/** Where a key of this computer is kept. `file` is a private key in `~/.ssh`, the others are SSH agents. */
export type SshKeySource = 'secretive' | 'onepassword' | 'agent' | 'file';

export interface SshSharedKey {
    /** `SHA256:…`, which names the key everywhere. */
    fingerprint: string;
    name: string;
    /** `ED25519`, `RSA`… */
    type: string;
    source: SshKeySource;
    shared: boolean;
}

/** An answer the user asked to keep, for a server and an account on it or for git signatures. */
export interface SshRule {
    id: string;
    deviceId: string;
    deviceName: string;
    allow: boolean;
    kind: 'login' | 'signature';
    /** The server's name, or its fingerprint when it has none. Absent for signatures. */
    host?: string;
    user?: string;
}

export interface SshSharingState {
    /** False where the system has no agent the app can use (only macOS for now). */
    supported: boolean;
    devices: {
        id: string;
        enabled: boolean /** It is connected, and it and the backend can carry requests. */;
        ready?: boolean;
    }[];
    keys: SshSharedKey[];
    rules: SshRule[];
    touchId: boolean;
    /** This Mac has Touch ID to ask for. */
    touchIdAvailable: boolean;
}

export type SshSharingUpdate =
    | { type: 'device'; id: string; name: string; enabled: boolean }
    | { type: 'key'; fingerprint: string; shared: boolean }
    | { type: 'touchId'; enabled: boolean }
    | { type: 'forget'; rule: string };

/** What the user decides about. */
export interface SshApprovalRequest {
    id: string;
    deviceName: string;
    origin: { kind: 'chat' | 'terminal' | 'git'; title?: string };
    kind: 'login' | 'signature';
    user?: string;
    host?: string;
    hostFingerprint?: string;
    /** The server proved its key, so the answer is of no use with another one. */
    verified: boolean;
    /** The name is from this Mac's known servers. Otherwise it is what the device calls it. */
    known: boolean;
    command?: string;
    /** What an SSH signature is for: `git` for a commit or a tag. */
    namespace?: string;
    key: { name: string; source: SshKeySource };
    /** Which answers can be kept for this request. */
    remember: SshRemember[];
    expiresAt: number;
}

export type SshRemember = 'once' | 'chat' | 'always';

export interface SshApprovalAnswer {
    allow: boolean;
    remember: SshRemember;
}

export interface SshKeysBridge {
    state: () => Promise<SshSharingState>;
    update: (update: SshSharingUpdate) => Promise<SshSharingState>;
    onChanged: (listener: (state: SshSharingState) => void) => () => void;
    /** Requests that wait for an answer, oldest first. */
    requests: () => Promise<SshApprovalRequest[]>;
    onRequests: (listener: (requests: SshApprovalRequest[]) => void) => () => void;
    answer: (id: string, answer: SshApprovalAnswer) => Promise<void>;
}

export const SSH_KEYS_CHANNELS = {
    state: 'desktop:ssh-keys-state',
    update: 'desktop:ssh-keys-update',
    changed: 'desktop:ssh-keys-changed',
    requests: 'desktop:ssh-keys-requests',
    requestsChanged: 'desktop:ssh-keys-requests-changed',
    answer: 'desktop:ssh-keys-answer',
} as const;
