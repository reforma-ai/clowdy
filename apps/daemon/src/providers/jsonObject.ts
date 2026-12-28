/** The object of a variable that holds JSON: an empty one when the variable is unset or blank, `undefined` when it holds anything else. */
export function jsonObject(raw: string | undefined): Record<string, unknown> | undefined {
    if (raw === undefined || raw.trim() === '') return {};

    try {
        const parsed: unknown = JSON.parse(raw);

        return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
            ? (parsed as Record<string, unknown>)
            : undefined;
    } catch {
        return undefined;
    }
}
