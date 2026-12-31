import { makeAutoObservable, runInAction } from 'mobx';

import { isUnknownRequest, TransportError } from '../daemon/transport';
import { displayError } from '../shared/i18nDaemon';

import type { DeviceTool, DeviceToolId } from '@clowdy/protocol';
import type { Transport } from '../daemon/transport';

/** The device catalog stays live after its first read, including installations started from a setup card. */
export class DeviceToolsStore {
    /** The last answer. It stays while a later read fails or runs. */
    tools: DeviceTool[] | undefined = undefined;
    /** `idle` until the first ask; `failed` when the last read failed (`tools` then keeps what was known); `unsupported` when the device is from before the tools. */
    status: 'idle' | 'loading' | 'ready' | 'failed' | 'unsupported' = 'idle';
    errorData: unknown = '';
    get error(): string {
        return displayError(this.errorData);
    }
    set error(value: unknown) {
        this.errorData = value;
    }
    #seq = 0;
    #inflight: Promise<void> | undefined;
    #scheduled = false;

    constructor(private readonly transport: Transport) {
        makeAutoObservable<DeviceToolsStore, 'transport'>(this, { transport: false });
    }

    /** Reads again. The newest request wins, so a slow answer never replaces a newer one, and the promise ends only when the newest has. Never rejects: a failure is `status` and `error`. */
    async refresh(): Promise<void> {
        const fetched = this.#fetch(++this.#seq);
        let waited = fetched;

        this.#inflight = fetched;

        if (this.status === 'idle') this.status = 'loading';

        await fetched;

        while (this.#inflight !== waited) {
            waited = this.#inflight!;
            await waited;
        }
    }

    async #fetch(request: number): Promise<void> {
        try {
            const setup = await this.transport.getDeviceTools();

            if (request !== this.#seq) return;

            runInAction(() => {
                this.tools = setup.tools;
                this.status = 'ready';
                this.error = '';
            });
        } catch (error) {
            if (request !== this.#seq) return;

            // A daemon reached directly says only by its answer that it has no such route.
            const unsupported =
                isUnknownRequest(error) ||
                (error instanceof TransportError && error.status === 404 && error.message.startsWith('No route '));

            runInAction(() => {
                if (unsupported) this.tools = undefined;
                this.status = unsupported ? 'unsupported' : 'failed';
                this.error = error;
            });
        }
    }

    /** The daemon says something changed: read again once, whatever the number of events, but only if the page ever asked. */
    changed(): void {
        if (this.status === 'idle' || this.#scheduled) return;

        this.#scheduled = true;
        queueMicrotask(() => {
            this.#scheduled = false;
            void this.refresh();
        });
    }

    async install(tool: DeviceToolId, licenseAccepted?: boolean): Promise<void> {
        await this.transport.installDeviceTool(tool, licenseAccepted);
        await this.refresh();
    }

    async ignore(tool: DeviceToolId, ignored: boolean): Promise<void> {
        await this.transport.ignoreDeviceTool(tool, ignored);
        await this.refresh();
    }
}

/** Source control and developer tools observe the same installation. */
export function deviceToolOperationId(id: DeviceToolId): string {
    if (id === 'git' || id === 'gh') return `github:${id}`;
    if (id === 'glab') return 'gitlab:glab';
    return `tool:${id}`;
}
