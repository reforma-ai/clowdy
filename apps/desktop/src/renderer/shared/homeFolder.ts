import { makeAutoObservable, observable } from 'mobx';

/**
 * The home folder of the person a daemon runs as, which `PathText` shows as `~`. `RootStore` sets the primary daemon's
 * path (`path`) and each daemon's transport-keyed home path (`setFor(transport, path)`). Unset until the daemon answers.
 */
class HomeFolder {
    path: string | undefined;
    readonly #byTransport = observable.map<object, string | undefined>({}, { deep: false });

    constructor() {
        makeAutoObservable(this);
    }

    set(path: string | undefined): void {
        this.path = path;
    }

    setFor(transport: object, path: string | undefined): void {
        this.#byTransport.set(transport, path);
    }

    forTransport(transport?: object): string | undefined {
        if (transport) {
            if (this.#byTransport.has(transport)) return this.#byTransport.get(transport);
            if ('isLocal' in transport && (transport as { isLocal?: boolean }).isLocal === false) return undefined;
        }
        return this.path;
    }
}

export const homeFolder = new HomeFolder();
