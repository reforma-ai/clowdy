import { randomUUID } from 'node:crypto';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { getLocale } from '@clowdy/i18n';
import * as m from '@clowdy/i18n/messages';

const OAUTH_TIMEOUT_MS = 5 * 60_000;
const MAX_ACTIVE_SESSIONS = 8;

export interface McpOAuthCallbackResult {
    state: string;
    code?: string;
    error?: string;
    errorDescription?: string;
}

export interface McpOAuthBroker {
    begin: () => Promise<{ sessionId: string; redirectUri: string }>;
    complete: (input: { sessionId: string; authorizeUrl: string; state: string }) => Promise<McpOAuthCallbackResult>;
    cancel: (sessionId: string) => Promise<void>;
    dispose: () => void;
}

interface ActiveSession {
    id: string;
    server: Server;
    redirectUri: string;
    expectedState?: string;
    timer?: ReturnType<typeof setTimeout>;
    resolve?: (result: McpOAuthCallbackResult) => void;
    reject?: (error: Error) => void;
    onCallback?: (url: URL, response: ServerResponse) => void;
}

function escapeHtml(text: string): string {
    return text
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;')
        .replaceAll('"', '&quot;')
        .replaceAll("'", '&#39;');
}

function renderLoopbackHtml(title: string, detail: string): string {
    return `<!doctype html>
<html lang="${getLocale()}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
  :root { color-scheme: light dark; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #f8f7f5; color: #1b1c1d; }
  @media (prefers-color-scheme: dark) { body { background: #171718; color: #f8f7f5; } .card { background: #202022; border-color: rgba(255,255,255,0.1); } .muted { color: rgba(248,247,245,0.68); } }
  .card { max-width: 24rem; padding: 2rem; border-radius: 0.75rem; border: 1px solid rgba(27,28,29,0.1); background: #fff; text-align: center; }
  h1 { margin: 0 0 0.5rem; font-size: 1.125rem; font-weight: 500; }
  .muted { margin: 0; font-size: 0.875rem; color: rgba(27,28,29,0.65); }
</style>
</head>
<body>
  <main class="card">
    <h1>${escapeHtml(title)}</h1>
    <p class="muted">${escapeHtml(detail)}</p>
  </main>
</body>
</html>`;
}

function sendHtml(response: ServerResponse, status: number, body: string): void {
    if (response.writableEnded) return;
    response.writeHead(status, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
        'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'",
    });
    response.end(body);
}

function isAllowedAuthorizeUrl(raw: string): boolean {
    try {
        const parsed = new URL(raw);
        return parsed.protocol === 'https:' || parsed.protocol === 'http:';
    } catch {
        return false;
    }
}

export function createMcpOAuthBroker(openUrl: (url: string) => Promise<void>): McpOAuthBroker {
    const sessions = new Map<string, ActiveSession>();

    const closeSession = (session: ActiveSession, force = true): Promise<void> => {
        if (session.timer) {
            clearTimeout(session.timer);
            session.timer = undefined;
        }
        sessions.delete(session.id);
        if (force) {
            session.server.closeAllConnections?.();
        } else {
            session.server.closeIdleConnections?.();
        }
        return new Promise(resolve => {
            session.server.close(() => resolve());
        });
    };

    const failSession = (session: ActiveSession, error: Error): void => {
        const reject = session.reject;
        session.resolve = undefined;
        session.reject = undefined;
        session.onCallback = undefined;
        void closeSession(session);
        reject?.(error);
    };

    return {
        async begin() {
            if (sessions.size >= MAX_ACTIVE_SESSIONS) {
                const oldest = sessions.values().next().value;
                if (oldest) failSession(oldest, new Error('OAuth sign-in replaced by a newer request'));
            }

            let sessionRef: ActiveSession | undefined;
            const server = createServer((request, response) => {
                if (request.method !== 'GET') {
                    response.writeHead(404);
                    response.end();
                    return;
                }
                let url: URL;
                try {
                    url = new URL(request.url ?? '/', 'http://127.0.0.1');
                } catch {
                    response.writeHead(400);
                    response.end();
                    return;
                }
                if (url.pathname !== '/callback') {
                    response.writeHead(404);
                    response.end();
                    return;
                }
                if (!sessionRef?.onCallback) {
                    sendHtml(
                        response,
                        400,
                        renderLoopbackHtml(
                            m.main_sign_in_could_not_be_completed(),
                            m.main_return_to_clowdy_and_try_again()
                        )
                    );
                    return;
                }
                sessionRef.onCallback(url, response);
            });

            await new Promise<void>((resolve, reject) => {
                server.once('error', reject);
                server.listen(0, '127.0.0.1', () => {
                    server.off('error', reject);
                    resolve();
                });
            });

            const address = server.address();
            if (!address || typeof address === 'string') {
                await new Promise<void>(resolve => server.close(() => resolve()));
                throw new Error('Could not bind loopback OAuth callback port');
            }

            const id = randomUUID();
            const redirectUri = `http://127.0.0.1:${address.port}/callback`;
            const session: ActiveSession = { id, server, redirectUri };
            sessionRef = session;
            sessions.set(id, session);
            session.timer = setTimeout(() => {
                failSession(session, new Error('OAuth sign-in timed out'));
            }, OAUTH_TIMEOUT_MS);

            return { sessionId: id, redirectUri };
        },

        async complete({ sessionId, authorizeUrl, state }) {
            const session = sessions.get(sessionId);
            if (!session) {
                throw new Error('OAuth session expired or was not found');
            }
            if (session.onCallback) {
                throw new Error('OAuth sign-in already in progress');
            }
            if (!state || typeof state !== 'string') {
                failSession(session, new Error('Invalid OAuth state'));
                throw new Error('Invalid OAuth state');
            }
            if (!isAllowedAuthorizeUrl(authorizeUrl)) {
                failSession(session, new Error('Invalid authorization URL'));
                throw new Error('Invalid authorization URL');
            }

            session.expectedState = state;
            const resultPromise = new Promise<McpOAuthCallbackResult>((resolve, reject) => {
                session.resolve = resolve;
                session.reject = reject;
                session.onCallback = (url, response) => {
                    const returnedState = url.searchParams.get('state');
                    if (returnedState !== session.expectedState) {
                        sendHtml(
                            response,
                            400,
                            renderLoopbackHtml(
                                m.main_sign_in_could_not_be_completed(),
                                m.main_return_to_clowdy_and_try_again()
                            )
                        );
                        return;
                    }

                    const code = url.searchParams.get('code') ?? undefined;
                    const error = url.searchParams.get('error') ?? undefined;
                    const errorDescription = url.searchParams.get('error_description') ?? undefined;
                    if (code && !error) {
                        sendHtml(
                            response,
                            200,
                            renderLoopbackHtml(m.main_mcp_oauth_complete(), m.main_mcp_oauth_return_to_clowdy())
                        );
                    } else {
                        sendHtml(
                            response,
                            400,
                            renderLoopbackHtml(
                                m.main_sign_in_could_not_be_completed(),
                                m.main_return_to_clowdy_and_try_again()
                            )
                        );
                    }

                    const finishResolve = session.resolve;
                    session.resolve = undefined;
                    session.reject = undefined;
                    session.onCallback = undefined;
                    // Let the browser read the callback page before dropping idle keep-alive sockets.
                    response.once('finish', () => {
                        void closeSession(session, false);
                    });
                    finishResolve?.({
                        state: returnedState,
                        ...(code && { code }),
                        ...(error && { error }),
                        ...(errorDescription && { errorDescription }),
                    });
                };
            });

            try {
                await openUrl(authorizeUrl);
            } catch (error) {
                const err = error instanceof Error ? error : new Error(String(error));
                failSession(session, err);
                throw err;
            }

            return resultPromise;
        },

        async cancel(sessionId) {
            const session = sessions.get(sessionId);
            if (!session) return;
            failSession(session, new Error('OAuth sign-in cancelled'));
        },

        dispose() {
            for (const session of [...sessions.values()]) {
                failSession(session, new Error('OAuth sign-in cancelled'));
            }
        },
    };
}
