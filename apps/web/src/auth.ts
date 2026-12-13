/** Browser-only contract: native /v1 and desktop polling are deliberately excluded. */
export interface Session {
    backendId: string;
    userId: string;
    csrf: string;
    expiresAt: number;
}
export interface Access {
    id: string;
    expiresAt: number | null;
    /** The browser session this page is signed in with (browser sessions only). */
    current?: boolean;
}
export interface DesktopRequest {
    id: string;
    state: string;
    port?: number;
}
export function parseLoopbackPort(value: string | null): number | undefined {
    if (!value || !/^\d{1,5}$/.test(value)) return undefined;
    const port = Number(value);
    return Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : undefined;
}
const DESKTOP_CALLBACK = 'clowdy-desktop-callback';
export function saveDesktopPort(desktop: DesktopRequest | null): void {
    if (desktop?.port === undefined) return;
    window.sessionStorage.setItem(
        DESKTOP_CALLBACK,
        JSON.stringify({ id: desktop.id, state: desktop.state, port: desktop.port })
    );
}
export function takeDesktopPort(id: string, state: string): number | undefined {
    const raw = window.sessionStorage.getItem(DESKTOP_CALLBACK);
    if (!raw) return undefined;
    window.sessionStorage.removeItem(DESKTOP_CALLBACK);
    try {
        const parsed = JSON.parse(raw) as { id?: unknown; state?: unknown; port?: unknown };
        if (parsed.id === id && parsed.state === state && typeof parsed.port === 'number') {
            return parseLoopbackPort(String(parsed.port));
        }
    } catch {
        /* Ignore malformed stored callback */
    }
    return undefined;
}
export function readEntry(location: Pick<Location, 'href'>, history: Pick<History, 'replaceState'>) {
    const url = new URL(location.href);
    const fragment = new URLSearchParams(url.hash.slice(1));
    const token = fragment.get('setup') ?? '';
    const invitation = fragment.get('invite') ?? fragment.get('invitation') ?? '';
    const emailEntry = ['register', 'reset', 'email'].find(key => fragment.has(key));
    const desktopCompleted = url.pathname === '/desktop-authorize' && url.searchParams.get('completed') === '1';
    const desktopFailed = url.pathname === '/desktop-authorize' && url.searchParams.get('failed') === '1';
    if (url.hash || desktopCompleted || desktopFailed) {
        const cleanSearch = new URLSearchParams(url.search);
        cleanSearch.delete('completed');
        cleanSearch.delete('failed');
        const query = cleanSearch.size ? `?${cleanSearch}` : '';
        history.replaceState(null, '', `${url.pathname}${query}`);
    }
    const id = url.searchParams.get('desktop');
    const state = url.searchParams.get('state');
    const port = parseLoopbackPort(url.searchParams.get('port'));
    return {
        token,
        invitation,
        ...(fragment.has('social') ? { social: fragment.get('social') } : {}),
        ...(fragment.has('social-linked') ? { socialLinked: fragment.get('social-linked') } : {}),
        ...(fragment.has('social-error') ? { socialError: fragment.get('social-error') } : {}),
        ...(fragment.has('provider') ? { socialProvider: fragment.get('provider') } : {}),
        ...(emailEntry
            ? { emailEntry: { kind: emailEntry as 'register' | 'reset' | 'email', token: fragment.get(emailEntry)! } }
            : {}),
        ...(desktopCompleted ? { desktopCompleted: true as const } : {}),
        ...(desktopFailed ? { desktopFailed: true as const } : {}),
        desktop: id && state ? ({ id, state, ...(port !== undefined ? { port } : {}) } as DesktopRequest) : null,
        invalidDesktop: !!(id || state) && !(id && state),
    };
}
export class AuthError extends Error {
    constructor(
        readonly status: number,
        message?: string
    ) {
        super(
            message ??
                (status === 403
                    ? 'Session changed or request denied. Refresh your session and try again.'
                    : status === 401
                      ? 'Not signed in or credentials were rejected'
                      : status === 429
                        ? 'Too many attempts. Wait before trying again.'
                        : 'Couldn’t complete the request. Check your connection and try again.')
        );
    }
}
// Cookies are shared by every backend on the same host, so the session also needs this origin-scoped proof.
const PROOF = 'clowdy-session-proof';
const proof = () => window.localStorage.getItem(PROOF) ?? '';
export async function auth<T>(path: string, body?: object, csrf?: string): Promise<T> {
    const response = await fetch(`/auth/${path}`, {
        method: body ? 'POST' : 'GET',
        credentials: 'same-origin',
        mode: 'same-origin',
        cache: 'no-store',
        redirect: 'error',
        signal: AbortSignal.timeout(15000),
        headers: {
            'x-clowdy-proof': proof(),
            ...(body ? { 'Content-Type': 'application/json', ...(csrf ? { 'x-clowdy-csrf': csrf } : {}) } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
    });
    if (!response.ok) {
        // Only the session check says the session is gone: a refused write (a wrong desktop code) keeps the proof.
        if (response.status === 401 && path === 'session') window.localStorage.removeItem(PROOF);
        let message: string | undefined;
        try {
            const error = await response.json();
            if (typeof error.message === 'string' && error.message.length <= 1000) message = error.message;
        } catch {
            /* A non-JSON response must not replace the safe fallback */
        }
        throw new AuthError(response.status, message);
    }
    const result = (await response.json()) as T & { proof?: string };
    if (
        (path === 'login' || path === 'social/exchange' || path === 'register/verify') &&
        typeof result.proof === 'string'
    ) {
        window.localStorage.setItem(PROOF, result.proof);
        delete result.proof;
    } else if (path === 'logout' || path === 'revoke-all') window.localStorage.removeItem(PROOF);
    return result;
}
