import { base64ToBytes, bytesToBase64 } from './base64';
import { ClowdyNative, type ClowdyNativePlugin, type NativeEvents } from './clowdyNative';

import type { PluginListenerHandle } from '@capacitor/core';
import type { FetchRequest } from '@clowdy/app/daemon/requestScheduler';

const abortError = () => new DOMException('Aborted', 'AbortError');
const emptyBody = (status: number) => status === 204 || status === 205 || status === 304;

/** Explicit native I/O for authenticated backends. WebView fetch remains untouched. */
export function createNativeFetch(plugin: ClowdyNativePlugin): FetchRequest {
    return async (input, init) => {
        const request = new Request(input, init);
        const signal = init?.signal ?? request.signal;
        if (signal.aborted) throw abortError();
        const requestId = crypto.randomUUID();
        const streaming = request.headers.get('accept')?.includes('text/event-stream') ?? false;
        const handles: PluginListenerHandle[] = [];
        let finished = false;
        let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
        let rejectAbort: (reason: DOMException) => void = () => undefined;
        const aborted = new Promise<never>((_, reject) => {
            rejectAbort = reject;
        });
        const cleanup = () => {
            signal.removeEventListener('abort', onAbort);
            for (const handle of handles.splice(0)) void handle.remove().catch(() => undefined);
        };
        const cancelNative = () => {
            const cancel = streaming ? plugin.httpStreamCancel({ requestId }) : plugin.httpCancel({ requestId });
            void cancel.catch(() => undefined);
        };
        const onAbort = () => {
            if (finished) return;
            finished = true;
            cancelNative();
            controller?.error(abortError());
            rejectAbort(abortError());
            cleanup();
        };
        signal.addEventListener('abort', onAbort, { once: true });
        const work = async () => {
            const bodyBase64 =
                request.body === null ? undefined : bytesToBase64(new Uint8Array(await request.arrayBuffer()));
            if (signal.aborted) throw abortError();
            const options = {
                requestId,
                url: request.url,
                method: request.method,
                headers: Object.fromEntries(request.headers),
                ...(bodyBase64 === undefined ? {} : { bodyBase64 }),
            };
            // Never permit an implicit redirect, including Request's default 'follow'.
            const redirect = init?.redirect ?? 'error';
            if (!streaming) {
                const result = await plugin.httpRequest({
                    ...options,
                    redirect: redirect === 'follow' ? 'follow' : 'error',
                });
                if (signal.aborted) throw abortError();
                if (
                    redirect !== 'follow' &&
                    (result.redirected || (result.status >= 300 && result.status < 400 && result.status !== 304))
                ) {
                    throw new TypeError('Native HTTP redirect refused');
                }
                return new Response(emptyBody(result.status) ? null : base64ToBytes(result.bodyBase64), result);
            }
            const stream = new ReadableStream<Uint8Array>({
                start(value) {
                    controller = value;
                },
                cancel() {
                    if (!finished) cancelNative();
                    finished = true;
                    cleanup();
                },
            });
            const listen = async <K extends 'httpStreamChunk' | 'httpStreamEnd'>(
                name: K,
                listener: (event: NativeEvents[K]) => void
            ) => {
                const handle = await plugin.addListener(name, listener);
                if (finished) await handle.remove();
                else handles.push(handle);
            };
            await listen('httpStreamChunk', event => {
                if (event.requestId === requestId && !finished) {
                    controller?.enqueue(base64ToBytes(event.chunkBase64));
                }
            });
            await listen('httpStreamEnd', event => {
                if (event.requestId !== requestId || finished) return;
                finished = true;
                if (event.error) controller?.error(new TypeError(event.error));
                else controller?.close();
                cleanup();
            });
            if (signal.aborted) throw abortError();
            const result = await plugin.httpStreamStart(options);
            if (signal.aborted) throw abortError();
            if (result.status >= 300 && result.status < 400 && result.status !== 304) {
                cancelNative();
                throw new TypeError('Native HTTP redirect refused');
            }
            return new Response(emptyBody(result.status) ? null : stream, result);
        };
        try {
            const response = await Promise.race([work(), aborted]);
            if (!streaming || response.body === null) {
                finished = true;
                cleanup();
            }
            return response;
        } catch (error) {
            finished = true;
            cleanup();
            throw error;
        }
    };
}

export const nativeFetch = createNativeFetch(ClowdyNative);

export default nativeFetch;
