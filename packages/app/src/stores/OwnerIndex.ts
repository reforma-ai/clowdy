/**
 * Which devices have a chat, a run or a worktree of an ID. Usually one does; two do when the data folder of one was copied to the other. Every owner is kept, so what one
 * device loads or drops says nothing about the other.
 */
export class OwnerIndex {
    readonly #owners = new Map<string, readonly string[]>();

    /** The devices that have it, the preferred one first. */
    of(id: string | null | undefined): readonly string[] {
        return (id && this.#owners.get(id)) || [];
    }

    add(id: string, daemonId: string): void {
        const owners = this.of(id);
        if (!owners.includes(daemonId)) this.#owners.set(id, [...owners, daemonId]);
    }

    /** For something the window itself just made or opened on the device. */
    prefer(id: string, daemonId: string): void {
        this.#owners.set(id, [daemonId, ...this.of(id).filter(owner => owner !== daemonId)]);
    }

    delete(id: string, daemonId: string): void {
        const owners = this.of(id).filter(owner => owner !== daemonId);
        if (owners.length > 0) this.#owners.set(id, owners);
        else this.#owners.delete(id);
    }

    /** The device is gone from the window. */
    drop(daemonId: string): void {
        for (const id of [...this.#owners.keys()]) this.delete(id, daemonId);
    }
}
