import { networkInterfaces } from 'node:os';

/** Specific interface addresses the person can choose for incoming Direct access. */
export function directInterfaces(): { name: string; address: string }[] {
    return Object.entries(networkInterfaces()).flatMap(([name, addresses]) =>
        (addresses ?? [])
            // Scoped IPv6 addresses cannot be used by the daemon’s Direct address validator
            .filter(address => !address.internal && !address.address.includes('%'))
            .map(address => ({ name, address: address.address }))
    );
}
