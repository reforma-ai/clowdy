import { randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';

import { setPreviewOriginActive } from '../browser/previewOrigin';

/** A single configured chat preview, never a destination proxy. The parent owns and aborts its workspace adapter. */
export class PreviewConnection {
    readonly #abort = new AbortController();
    #server?: Server;
    #origin?: string;
    constructor(private readonly request: (path: string, signal: AbortSignal) => Promise<Response>) {}

    async start(): Promise<string> {
        if (this.#abort.signal.aborted) throw new Error('Preview closed');
        this.#server = createServer((req, res) => {
            void (async () => {
                const path = req.url ?? '';
                if (
                    req.headers.host !== new URL(this.#origin!).host ||
                    req.method !== 'GET' ||
                    !path.startsWith('/') ||
                    path.startsWith('//') ||
                    /[\\#\r\n]/.test(path) ||
                    path.length > 8192
                ) {
                    res.writeHead(403).end();
                    return;
                }
                const abort = new AbortController();
                res.on('close', () => abort.abort());
                const response = await this.request(
                    path,
                    AbortSignal.any([this.#abort.signal, abort.signal, AbortSignal.timeout(30000)])
                );
                if (res.destroyed) return;
                res.setHeader(
                    'content-security-policy',
                    "default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-src 'none'; object-src 'none'; base-uri 'self'; form-action 'none'; frame-ancestors 'none'; worker-src 'none'"
                );
                res.setHeader('referrer-policy', 'no-referrer');
                res.setHeader('x-content-type-options', 'nosniff');
                res.setHeader('cache-control', 'no-store');
                const contentType = response.headers.get('content-type');
                if (contentType) res.setHeader('content-type', contentType);
                if (response.status >= 300 && response.status < 400) {
                    await response.body?.cancel();
                    res.writeHead(502).end();
                    return;
                }
                const reader = response.body?.getReader();
                let size = 0;
                const chunks: Uint8Array[] = [];
                if (reader) {
                    while (true) {
                        const result = await reader.read();
                        if (result.done) break;
                        size += result.value.byteLength;
                        if (size > 16 * 1024 * 1024) {
                            await reader.cancel();
                            res.writeHead(502).end();
                            return;
                        }
                        chunks.push(result.value);
                    }
                }
                res.writeHead(response.status);
                for (const chunk of chunks) res.write(chunk);
                res.end();
            })().catch(() => {
                if (!res.destroyed) res.writeHead(502).end();
            });
        });
        this.#server.on('upgrade', (_req, socket) => socket.destroy());
        await new Promise<void>((resolve, reject) => {
            this.#server!.once('error', reject);
            this.#server!.listen(0, '127.0.0.1', resolve);
        });
        if (this.#abort.signal.aborted) {
            this.stop();
            throw new Error('Preview closed');
        }
        const port = (this.#server.address() as { port: number }).port;
        this.#origin = `http://clowdy-preview-${randomBytes(32).toString('hex')}.localhost:${port}`;
        setPreviewOriginActive(this.#origin, true);
        return this.#origin;
    }

    stop(): void {
        this.#abort.abort();
        if (this.#origin) setPreviewOriginActive(this.#origin, false);
        this.#server?.closeAllConnections();
        this.#server?.close();
    }
}
