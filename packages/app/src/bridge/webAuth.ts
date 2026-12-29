import type { BackendBrowserProfile, BackendMachinePlatform, BackendSocialProviderId } from '@clowdy/protocol';

export interface WebAuthSession {
    backendId: string;
    userId: string;
    csrf: string;
    expiresAt: number;
}

export interface WebAuthAccess {
    id: string;
    expiresAt: number | null;
    name?: string | null;
    userAgent?: string | null;
    /** The system of a desktop app, once it has told the backend. */
    platform?: BackendMachinePlatform | null;
    /** The device a desktop app runs on, when it is one of the account's. Signing the app out removes it. */
    machineId?: string | null;
    updatedAt?: number | null;
    /** Set by the backend for the authenticated browser or desktop identity. */
    current?: boolean;
}

export interface WebAuthCapabilities {
    providers: BackendSocialProviderId[];
    emailVerification: boolean;
    passwordRecovery: boolean;
    canCreateOrganization: boolean;
    /** False on Desktop where password/OAuth/cookie flows live in the browser at `externalAccountUrl`. */
    browserAccount?: boolean;
    externalAccountUrl?: string;
}

/** Browser session (`/auth/*`) bridge passed from `apps/web` to shared Settings views in `@clowdy/app`. */
export interface WebAuthBridge {
    readonly session: WebAuthSession;
    readonly capabilities: WebAuthCapabilities;
    /** Address of the web version, which opens invitation links. Absent in the web version itself, where it is the page's own origin. */
    readonly webUrl?: string;
    request: <T = unknown>(path: string, body?: object) => Promise<T>;
    onSignedOut: () => void;
    onAccountChange: () => void;
    onProfileChange?: (profile: BackendBrowserProfile) => void;
    /** Starts a browser OAuth linking redirect; defaults to `window.location.assign` with return path saved. */
    onSocialRedirect?: (url: string, returnPath: string) => void;
    /** Extracts an HTTP status from a rejected `request` error when available. */
    statusOfError?: (error: unknown) => number | undefined;
}
