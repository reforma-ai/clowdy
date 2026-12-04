/** Remote agents address the daemon host, not the desktop's loopback interface. */
export function isRemoteLoopback(value: string): boolean {
    const url = URL.parse(value);
    if (!url) return true;
    const host = url.hostname
        .toLowerCase()
        .replace(/^\[|\]$/g, '')
        .replace(/\.$/, '');
    if (host === 'localhost' || host.endsWith('.localhost') || host === 'localhost.localdomain') return true;
    if (host === '::1' || host === '::' || host.startsWith('127.') || host.startsWith('0.')) return true;
    // WHATWG URL normalizes IPv4-mapped IPv6 addresses to hexadecimal pairs.
    const mapped = /^::ffff:([\da-f]{1,4}):([\da-f]{1,4})$/.exec(host);
    return !!mapped && (Number.parseInt(mapped[1], 16) >> 8 === 127 || Number.parseInt(mapped[1], 16) === 0);
}
