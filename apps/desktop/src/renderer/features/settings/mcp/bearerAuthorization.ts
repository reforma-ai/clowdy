export function isAuthorizationHeader(name: string): boolean {
    return name.toLowerCase() === 'authorization';
}

export function bearerAuthorization(headers: Record<string, string> | undefined) {
    const [header, ...duplicates] = Object.entries(headers ?? {}).filter(([name]) => isAuthorizationHeader(name));
    if (!header || duplicates.length > 0) return undefined;

    const [name, value] = header;
    const token = value.trim().match(/^Bearer[ \t]+(\S+)$/i)?.[1];
    return token ? { name, token } : undefined;
}
