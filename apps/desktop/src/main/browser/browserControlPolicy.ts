import { isLocalHostname } from '../../shared/linkDestinations';

/** Remote agents address the daemon host, not the desktop's loopback interface. */
export function isRemoteLoopback(value: string): boolean {
    const url = URL.parse(value);
    return !url || isLocalHostname(url.hostname);
}
