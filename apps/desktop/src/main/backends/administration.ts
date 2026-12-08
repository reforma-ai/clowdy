import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';

import type { BackendTarget } from './client';

/** Probe only the registered origin, without credentials or redirects */
export function administrationAvailable({ url, ca }: BackendTarget): Promise<boolean> {
    const origin = new URL('/', url);
    return new Promise((resolve, reject) => {
        const request = (origin.protocol === 'https:' ? httpsRequest : httpRequest)(
            origin,
            {
                method: 'HEAD',
                agent: false,
                ...(origin.protocol === 'https:' && ca && { ca }),
                signal: AbortSignal.timeout(8000),
            },
            response => {
                response.resume();
                resolve(
                    response.statusCode === 200 && /^text\/html(?:;|$)/i.test(response.headers['content-type'] ?? '')
                );
            }
        );
        request.on('error', () => reject(new Error("Can't reach backend administration")));
        request.end();
    });
}
