import { hostedBrowserFaviconSchema } from '@clowdy/protocol/hostedBrowserStream';

/** Must reject/cancel only this request on timeout, never stop the tab or browser pipe. */
export type FaviconRequest = (
    method: 'Page.createIsolatedWorld' | 'Runtime.evaluate',
    params: Record<string, unknown>,
    signal: AbortSignal
) => Promise<Record<string, unknown>>;

// Fixed browser-owned program, never supplied by a viewer. Runs without universal access.
const RETRIEVE = `async function retrieve() {
	const candidate = new URL(
		document.querySelector('link[rel~="icon"]')?.getAttribute("href") ||
			"/favicon.ico",
		document.baseURI,
	);
	if (
		candidate.origin !== location.origin ||
		!/^https?:$/.test(candidate.protocol) ||
		candidate.username ||
		candidate.password
	)
		return { status: "unsupported-origin" };
	const abort = new AbortController();
	const timer = setTimeout(() => abort.abort(), 400);
	try {
		const response = await fetch(candidate, {
			credentials: "omit",
			redirect: "error",
			signal: abort.signal,
			cache: "no-store",
		});
		if (!response.ok) return { status: "http" };
		if (response.headers.get("content-type")?.split(";")[0] !== "image/png")
			return { status: "type" };
		if (Number(response.headers.get("content-length")) > 65536)
			return { status: "size" };
		const reader = response.body.getReader();
		const chunks = [];
		let size = 0;
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			size += value.length;
			if (size > 65536) {
				await reader.cancel();
				return { status: "size" };
			}
			chunks.push(value);
		}
		const bytes = new Uint8Array(size);
		let offset = 0;
		for (const part of chunks) {
			bytes.set(part, offset);
			offset += part.length;
		}
		if (
			size < 33 ||
			![137, 80, 78, 71, 13, 10, 26, 10].every((v, i) => bytes[i] === v)
		)
			return { status: "signature" };
		const view = new DataView(bytes.buffer);
		if (view.getUint32(8) !== 13 || ![73, 72, 68, 82].every((v, i) => bytes[12 + i] === v)) return {status: 'header'};
    const width = view.getUint32(16),
			height = view.getUint32(20);
		if (!width || !height || width > 256 || height > 256)
			return { status: "dimensions" };
		const bitmap = await createImageBitmap(
			new Blob([bytes], { type: "image/png" }),
		);
		if (bitmap.width !== width || bitmap.height !== height) {
			bitmap.close();
			return { status: "decoded-dimensions" };
		}
		const canvas = document.createElement("canvas");
		canvas.width = 32;
		canvas.height = 32;
		canvas.getContext("2d").drawImage(bitmap, 0, 0, 32, 32);
		bitmap.close();
		const src = canvas.toDataURL("image/png");
		if (src.length > 8192) return { status: "output-size" };
		return { status: "ok", src, inputBytes: size };
	} catch (error) {
		return { status: "failed", reason: error.name };
	} finally {
		clearTimeout(timer);
		abort.abort();
	}
}`;

/** Best-effort same-origin PNG icon. Missing/unsupported/error results are always the placeholder. */
export async function loadHostedBrowserFavicon(
    request: FaviconRequest,
    frameId: string,
    signal: AbortSignal,
    isCurrent: () => boolean
): Promise<string | undefined> {
    const current = () => {
        try {
            return isCurrent();
        } catch {
            return false;
        }
    };
    if (signal.aborted || !current()) return;
    const abort = new AbortController();
    const stop = () => abort.abort();
    signal.addEventListener('abort', stop, { once: true });
    let expired!: () => void;
    const deadline = new Promise<undefined>(resolve => {
        expired = () => resolve(undefined);
    });
    const onAbort = () => expired();
    abort.signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(stop, 1500);
    const work = async () => {
        const world = await request(
            'Page.createIsolatedWorld',
            {
                frameId,
                worldName: 'clowdy-hosted-favicon',
                grantUniveralAccess: false,
            },
            abort.signal
        );
        if (abort.signal.aborted || !current() || typeof world.executionContextId !== 'number') return;
        const evaluated = await request(
            'Runtime.evaluate',
            {
                expression: `(${RETRIEVE})()`,
                contextId: world.executionContextId,
                awaitPromise: true,
                returnByValue: true,
                timeout: 1000,
            },
            abort.signal
        );
        if (abort.signal.aborted || !current() || evaluated.exceptionDetails) return;
        const result = evaluated.result as { value?: { src?: unknown } } | undefined;
        const parsed = hostedBrowserFaviconSchema.safeParse(result?.value?.src);
        return parsed.success ? parsed.data : undefined;
    };
    try {
        return await Promise.race([work().catch(() => undefined), deadline]);
    } finally {
        clearTimeout(timer);
        signal.removeEventListener('abort', stop);
        abort.signal.removeEventListener('abort', onAbort);
        abort.abort();
    }
}
