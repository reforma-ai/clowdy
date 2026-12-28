import { parsePullRequestUrl } from '@clowdy/protocol';
import { observable, runInAction } from 'mobx';
import { useEffect } from 'react';

import { useOptionalPlaceTransport } from '../../daemon/usePlaceTransport';
import { useOptionalProjectState } from '../../stores/hooks';

import type { ProjectId, TaskReference } from '@clowdy/protocol';
import type { Transport } from '../../daemon/transport';

/** A title is asked again when a list that shows it opens this long after it was read. */
const FRESH_MS = 5 * 60_000;

/** The titles one device read, by space and address, for every list that shows the same pull request. */
class PullRequestTitles {
    readonly #titles = observable.map<string, string>();
    readonly #readAt = new Map<string, number>();

    constructor(private readonly transport: Transport) {}

    titleOf(projectId: ProjectId, url: string): string | undefined {
        return this.#titles.get(keyOf(projectId, url));
    }

    /** Reads a title that is not known or is old. A failure keeps what was known and is asked again by the next list. */
    async read(projectId: ProjectId, url: string): Promise<void> {
        const key = keyOf(projectId, url);
        const at = this.#readAt.get(key);
        if (at !== undefined && Date.now() - at < FRESH_MS) return;

        this.#readAt.set(key, Date.now());
        try {
            const { title } = await this.transport.getPullRequestTitle(projectId, url);
            if (title) runInAction(() => this.#titles.set(key, title));
            else this.#readAt.delete(key);
        } catch {
            this.#readAt.delete(key);
        }
    }
}

const keyOf = (projectId: ProjectId, url: string) => `${projectId} ${url}`;
const stores = new WeakMap<Transport, PullRequestTitles>();

function titlesOf(transport: Transport): PullRequestTitles {
    let store = stores.get(transport);
    if (!store) {
        store = new PullRequestTitles(transport);
        stores.set(transport, store);
    }
    return store;
}

const addressOf = (url: string) => parsePullRequestUrl(url)?.url;

/**
 * The titles the pull requests among `references` have on their site, read by the device of the place. Answers the title for a URL, or nothing until it is read or when it cannot be. Call it
 * from an observer.
 */
export function usePullRequestTitles(references: readonly TaskReference[]): (url: string) => string | undefined {
    const transport = useOptionalPlaceTransport();
    const projectId = useOptionalProjectState()?.id;
    const store = transport && titlesOf(transport);
    const addresses = references.flatMap(reference =>
        reference.kind === 'url' ? (addressOf(reference.url) ?? []) : []
    );
    const asked = [...new Set(addresses)].join('\n');

    useEffect(() => {
        if (!store || !projectId || !asked) return;
        for (const address of asked.split('\n')) void store.read(projectId, address);
    }, [store, projectId, asked]);

    return url => {
        const address = addressOf(url);

        return address && projectId ? store?.titleOf(projectId, address) : undefined;
    };
}
