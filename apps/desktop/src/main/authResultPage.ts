import { createHash } from 'node:crypto';
import { getLocale } from '@clowdy/i18n';
import * as m from '@clowdy/i18n/messages';

import type { ServerResponse } from 'node:http';

declare const __CLOWDY_AUTH_STYLES__: string;
declare const __CLOWDY_AUTH_SCRIPT__: string;

// The shell embeds these assets because the loopback server may close as soon as this response finishes.
const styles = typeof __CLOWDY_AUTH_STYLES__ === 'string' ? __CLOWDY_AUTH_STYLES__ : '';
const script = typeof __CLOWDY_AUTH_SCRIPT__ === 'string' ? __CLOWDY_AUTH_SCRIPT__ : '';
const scriptPolicy = script ? `; script-src 'sha256-${createHash('sha256').update(script).digest('base64')}'` : '';

function escapeHtml(value: string): string {
    return value.replace(/[&<>"']/g, char => `&#${char.charCodeAt(0)};`);
}

export function sendAuthResultPage(response: ServerResponse, status: 200 | 400): void {
    if (response.writableEnded) return;

    const title = escapeHtml(status === 200 ? m.main_mcp_oauth_complete() : m.main_sign_in_could_not_be_completed());
    const detail = escapeHtml(
        status === 200 ? m.main_mcp_oauth_return_to_clowdy() : m.main_return_to_clowdy_and_try_again()
    );

    response.writeHead(status, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
        'x-content-type-options': 'nosniff',
        'content-security-policy': `default-src 'none'; style-src 'unsafe-inline'; img-src data:${scriptPolicy}`,
    });
    response.end(`<!doctype html>
<html lang="${getLocale()}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${title}</title>
<style>${styles}</style>
</head>
<body>
    <main class="auth-page">
        <div class="auth-column">
            <div class="auth-brand"><span class="auth-brand-icon" aria-hidden="true"></span>Clowdy</div>
            <div class="auth-body">
                <header>
                    <h1 class="auth-heading">${title}</h1>
                    <p class="auth-caption">${detail}</p>
                </header>
            </div>
        </div>
        <div class="auth-presentation" aria-hidden="true"><canvas class="auth-pattern"></canvas></div>
    </main>
    ${script ? `<script>${script}</script>` : ''}
</body>
</html>`);
}
