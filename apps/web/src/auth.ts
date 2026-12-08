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
export function readEntry(location: Pick<Location, 'href'>, history: Pick<History, 'replaceState'>) {
    const url = new URL(location.href);
    const fragment = new URLSearchParams(url.hash.slice(1));
    const token = fragment.get('setup') ?? '';
    const invitation = fragment.get('invite') ?? '';
    if (url.hash) history.replaceState(null, '', `${url.pathname}${url.search}`);
    const id = url.searchParams.get('desktop');
    const state = url.searchParams.get('state');
    return {
        token,
        invitation,
        desktop: id && state ? { id, state } : null,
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
        throw new AuthError(response.status);
    }
    const result = (await response.json()) as T & { proof?: string };
    if (path === 'login' && typeof result.proof === 'string') {
        window.localStorage.setItem(PROOF, result.proof);
        delete result.proof;
    } else if (path === 'logout' || path === 'revoke-all') window.localStorage.removeItem(PROOF);
    return result;
}
