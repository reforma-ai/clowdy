import { createHash } from 'node:crypto';
import { get } from 'node:http';
import { parseBackendWorkspaceBody } from '@clowdy/protocol';

import { CommandError, conflict, invalid, unavailable } from '../../errors';
import { failure } from '../../http/responses';
import { readServerEntries } from '../../servers/config';
import { chatWorkspaceContext } from './workspaceContext';

import type { BackendWorkspaceRoute } from '@clowdy/protocol';
import type { Store } from '../../store';
import type { WorkerMembership, WorkerStore } from './store';

const MAX_PREVIEW_BYTES = 16 * 1024 * 1024;

/** One GET to a configured exact loopback origin. No redirects, environment proxies, cookies or caller headers. */
function loopbackGet(url: URL, path: string, signal: AbortSignal): Promise<Response> {
    return new Promise((resolve, reject) => {
        const request = get(
            {
                hostname: url.hostname === '[::1]' ? '::1' : '127.0.0.1',
                port: url.port || 80,
                path,
                headers: { host: url.host, 'accept-encoding': 'identity' },
                signal,
            },
            response => {
                void (async () => {
                    try {
                        const status = response.statusCode ?? 502;
                        if (status >= 300 && status < 400) throw unavailable('Preview redirects are not supported');
                        if (response.headers['content-encoding'] && response.headers['content-encoding'] !== 'identity')
                            throw unavailable('Compressed preview responses are not supported');
                        const chunks: Buffer[] = [];
                        let length = 0;
                        for await (const chunk of response) {
                            length += chunk.length;
                            if (length > MAX_PREVIEW_BYTES) throw unavailable('Preview response is too large');
                            chunks.push(Buffer.from(chunk));
                        }
                        const headers = new Headers({ 'cache-control': 'no-store' });
                        if (typeof response.headers['content-type'] === 'string')
                            headers.set('content-type', response.headers['content-type']);
                        resolve(
                            new Response(status === 204 || status === 205 ? null : Buffer.concat(chunks), {
                                status,
                                headers,
                            })
                        );
                    } catch (error) {
                        response.destroy();
                        reject(error);
                    }
                })();
            }
        );
        request.setTimeout(30_000, () => request.destroy(new Error('Preview timeout')));
        request.on('upgrade', (_response, socket) => {
            socket.destroy();
            reject(unavailable('Preview upgrades are not supported'));
        });
        request.on('error', reject);
    });
}

export async function chatPreview(
    store: Store,
    worker: WorkerStore,
    membership: WorkerMembership,
    expected: { folderId: string; mode: 'root' | 'worktree' },
    managedRoot: string,
    route: BackendWorkspaceRoute,
    raw: string,
    signal: AbortSignal
): Promise<Response> {
    try {
        const canonical = parseBackendWorkspaceBody('chat-preview-http', raw);
        if (!canonical) throw invalid('Invalid preview request');
        const body = JSON.parse(canonical);
        const context = chatWorkspaceContext(
            store,
            worker,
            membership,
            route.target,
            expected,
            managedRoot,
            signal,
            body.expectedPlace
        );
        if (context.state !== 'ready') throw conflict('Workspace is not ready');
        const configured = async () => {
            const launch = context.place.workspace
                ? { path: context.place.path, checkoutPath: context.place.folder.path }
                : { path: context.place.path };
            const { entries } = await readServerEntries(launch);
            const entry = entries.find(candidate => candidate.name === body.name);
            if (!entry || entry.problem || !entry.url) throw invalid('Configured preview is unavailable');
            const url = new URL(entry.url);
            if (
                url.protocol !== 'http:' ||
                !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
                url.username ||
                url.password
            )
                throw invalid('Preview supports HTTP loopback endpoints only');
            if (createHash('sha256').update(url.href, 'utf8').digest('hex') !== body.expectedEndpoint)
                throw conflict('Configured preview changed');
            return url;
        };
        const origin = await configured();
        context.assertCurrent();
        const response = await loopbackGet(origin, body.path, signal);
        context.assertCurrent();
        if ((await configured()).href !== origin.href) throw conflict('Configured preview changed');
        context.assertCurrent();
        return response;
    } catch (error) {
        if (signal.aborted) throw error;
        if (error instanceof CommandError) return failure(error.code, error.message, error.details);
        return failure('unavailable', 'Configured preview did not answer');
    }
}
