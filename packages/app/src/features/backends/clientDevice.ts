/** A display label for sign-ins and pending approvals, derived from the reported user agent. */
export function describeClientAgent(ua: string) {
    const browser = /Edg(?:A|iOS)?\//.test(ua)
        ? 'Edge'
        : /Chrome\/|CriOS\//.test(ua)
          ? 'Chrome'
          : /Firefox\/|FxiOS\//.test(ua)
            ? 'Firefox'
            : /Safari\//.test(ua)
              ? 'Safari'
              : undefined;
    const platform = /iPhone/.test(ua)
        ? 'iPhone, iOS'
        : /iPad/.test(ua)
          ? 'iPad, iPadOS'
          : /Android/.test(ua)
            ? 'Android'
            : /Mac OS|Macintosh/.test(ua)
              ? 'macOS'
              : /Windows/.test(ua)
                ? 'Windows'
                : /Linux/.test(ua)
                  ? 'Linux'
                  : undefined;
    return { browser, platform };
}
