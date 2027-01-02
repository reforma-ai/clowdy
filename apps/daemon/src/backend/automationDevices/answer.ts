import { readCapped } from '../workspace/wire';

/**
 * The JSON of a device's answer, or `undefined` for one that is longer than `maxBytes`, broke off or is no JSON. A device can send anything, so every answer that Cloud
 * asks for by itself is read here, and no more of it than that is ever in memory.
 */
export async function readAnswer(response: Response, maxBytes: number): Promise<unknown> {
    const read = await readCapped(response.body, maxBytes);
    if (typeof read === 'string') return undefined;
    try {
        return JSON.parse(read.text) as unknown;
    } catch {
        return undefined;
    }
}
