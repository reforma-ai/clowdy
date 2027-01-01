/**
 * Where a key is kept. On a computer `file` is a private key in `~/.ssh`, and `secretive`, `onepassword` and `agent` are SSH agents. The others are
 * the secure hardware of a phone.
 */
export type SshKeySource = 'secretive' | 'onepassword' | 'agent' | 'file' | 'secure-enclave' | 'strongbox' | 'keystore';

export interface SshSharedKey {
    /** `SHA256:…`, which names the key everywhere. */
    fingerprint: string;
    name: string;
    /** `ED25519`, `RSA`… */
    type: string;
    source: SshKeySource;
    shared: boolean;
    /** The line for `authorized_keys`. Absent when the key cannot be written as one. */
    publicKey?: string;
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
    /** False where the system has no agent and no secure hardware the app can use. */
    supported: boolean;
    /** Whether the user's own devices may ask. */
    enabled: boolean;
    /** Devices that are connected and, with their backend, can carry requests. */
    readyDevices: string[];
    keys: SshSharedKey[];
    rules: SshRule[];
    touchId: boolean;
    /** There is Touch ID, or what the phone has instead, to ask for. */
    touchIdAvailable: boolean;
    /** What the keys are on. Absent means a Mac. */
    deviceKind?: 'mac' | 'phone';
    /** The app makes and deletes the keys itself, as on a phone. */
    canManageKeys?: boolean;
    /** What `touchId` is called here. Absent means Touch ID. */
    biometricLabel?: 'touchId' | 'faceId' | 'biometrics';
    /** The hardware asks for every signature, so it cannot be switched off. */
    biometricAlwaysRequired?: boolean;
}

export type SshSharingUpdate =
    | { type: 'enabled'; enabled: boolean }
    | { type: 'key'; fingerprint: string; shared: boolean }
    | { type: 'touchId'; enabled: boolean }
    | { type: 'forget'; rule: string }
    /** Only where `canManageKeys` is on, as is `deleteKey`. */
    | { type: 'createKey'; name?: string }
    | { type: 'deleteKey'; fingerprint: string };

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
    /** The name is from the known servers of the device with the key. Otherwise it is what the device calls it. */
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
