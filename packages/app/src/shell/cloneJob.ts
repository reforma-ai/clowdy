import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { GitFolder } from '@clowdy/icons/14';

import { type Transport, TransportError } from '../daemon/transport';
import { showGitFailure } from '../features/changes/GitFailureDialog';
import { openGitSetupModal } from '../features/changes/GitSetupModal';
import { presentCloneError } from '../features/spaceFolders/cloneErrorCopy';

import type { GitCloneRequest } from '@clowdy/protocol';
import type { RootStore } from '../stores/RootStore';

/** What a clone that stopped says: git's line, and the hint the daemon added to it. */
export interface CloneFailure {
    message: string;
    hint?: string;
    details?: unknown;
}

export const reasonOf = (error: unknown, fallback = m.desktop_settings_clone_failed()): CloneFailure => ({
    details: error instanceof TransportError ? error.details : undefined,
    message: error instanceof Error && error.message ? error.message : fallback,
    ...(error instanceof TransportError && error.hint && { hint: error.hint }),
});

export const isAbort = (error: unknown): boolean => error instanceof DOMException && error.name === 'AbortError';

/** Where a clone is, as its row and its notification say it. */
export interface CloneProgress {
    label: string;
    /** 0 to 100; absent while git has not said. */
    percent?: number;
}

/**
 * One clone that runs on its own, whatever window started it. It owns the request to the daemon (closing it is what cancels the clone, and the daemon takes away what it made), the
 * cancellable progress notification, and the notices when it ends. The windows only look at it: a form lists its folder while it runs (`useDraftFolders`) and says what to do with
 * the folder when it is made, which `result` carries.
 */
export class CloneJob {
    failure?: CloneFailure;
    /** Where the daemon moved the files that were in the folder (`moveAside`). */
    movedTo?: string;
    readonly url: string;
    /** Where the repository is cloned to, as the daemon said before the clone: the real folder may be written differently (`result`). */
    readonly path: string;
    /** The real folder once the clone is made, `undefined` when it failed or was cancelled. Never rejects. */
    readonly result: Promise<string | undefined>;
    readonly #controller = new AbortController();
    readonly #listeners = new Set<() => void>();
    #progress: CloneProgress = {
        get label() {
            return m.desktop_settings_clone_started();
        },
    };

    /** `isQuiet`: whoever started the clone tells the user about it, for several that run as one. */
    constructor(
        transport: Transport,
        { url, path, moveAside }: GitCloneRequest,
        {
            isQuiet = false,
            root,
            deviceName,
            onRetry,
        }: { isQuiet?: boolean; root?: RootStore | null; deviceName?: string; onRetry?: () => void } = {}
    ) {
        this.url = url;
        this.path = path;
        this.result = this.#run(
            transport,
            { url, path, ...(moveAside && { moveAside }) },
            { isQuiet, root, deviceName, onRetry }
        );
    }

    /** For `useSyncExternalStore`. */
    subscribe = (listener: () => void): (() => void) => {
        this.#listeners.add(listener);

        return () => void this.#listeners.delete(listener);
    };

    getSnapshot = (): CloneProgress => this.#progress;

    /** Stops the clone and takes away what it made. Nothing when it has ended. */
    cancel(): void {
        this.#controller.abort();
    }

    async #run(
        transport: Transport,
        request: GitCloneRequest,
        {
            isQuiet,
            root,
            deviceName,
            onRetry,
        }: { isQuiet: boolean; root?: RootStore | null; deviceName?: string; onRetry?: () => void }
    ): Promise<string | undefined> {
        const controller = this.#controller;
        const progress = isQuiet
            ? undefined
            : toast.progress({
                  title: m.desktop_settings_clone_pending(),
                  icon: GitFolder,
                  total: 100,
                  initialValue: null,
                  format: () => {
                      const { label, percent } = this.#progress;

                      return percent === undefined ? label : `${label} ${percent}%`;
                  },
                  cancel: { label: m.common_cancel(), onPress: () => controller.abort() },
              });

        try {
            const made = await transport.cloneGit(
                request,
                next => {
                    const percent =
                        next.percent === undefined ? undefined : Math.min(100, Math.max(0, Math.round(next.percent)));

                    if (next.movedTo) this.movedTo = next.movedTo;

                    this.#progress = { label: next.label, ...(percent !== undefined && { percent }) };
                    progress?.update(percent ?? null);

                    for (const listener of this.#listeners) listener();
                },
                controller.signal
            );

            if (controller.signal.aborted) return undefined;

            if (!isQuiet) toast.success({ title: m.desktop_settings_clone_succeeded(), message: made, timeout: 0 });

            return made;
        } catch (error) {
            if (!controller.signal.aborted && !isAbort(error)) {
                const failure = reasonOf(error);
                this.failure = failure;

                if (isQuiet) return undefined;

                const presented = presentCloneError(failure);
                if (presented.setupProblem) {
                    openGitSetupModal({ root, transport, deviceName, failure, url: request.url, onRetry });
                } else if (presented.githubAccess) {
                    showGitFailure(m.desktop_settings_clone_failed(), failure, undefined, transport);
                } else {
                    toast.error({
                        title: m.desktop_settings_clone_failed(),
                        message: [failure.message, failure.hint].filter(Boolean).join(' — '),
                        timeout: 10000,
                    });
                }
            }

            return undefined;
        } finally {
            progress?.close();
        }
    }
}
