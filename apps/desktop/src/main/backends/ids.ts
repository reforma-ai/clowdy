import { randomBytes } from 'node:crypto';

const CONNECTION_ID = /^bk_[a-f0-9]{16}$/;

/** A remote connection's id: made here, never chosen by the page. The local connection (`local`) has none of these. */
export function isBackendConnectionId(value: unknown): value is string {
    return typeof value === 'string' && CONNECTION_ID.test(value);
}

export function newBackendConnectionId(taken: (id: string) => boolean): string {
    let id: string;

    do id = `bk_${randomBytes(8).toString('hex')}`;
    while (taken(id));

    return id;
}
