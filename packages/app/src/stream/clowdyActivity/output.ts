import { isRecord } from '../toolView';

/** An error belongs in the ordinary shell display, including errors on read results. */
function containsError(value: unknown, depth = 0): boolean {
    if (depth > 40) return true;
    if (Array.isArray(value)) return value.some(item => containsError(item, depth + 1));
    if (!isRecord(value)) return false;
    return Object.entries(value).some(
        ([key, item]) =>
            (key === 'error' && item !== null && item !== undefined && item !== '') ||
            (key === 'errors' && Array.isArray(item) && item.length > 0) ||
            containsError(item, depth + 1)
    );
}

export function parseOutput(output: unknown, workflowList = false): Record<string, unknown> | undefined {
    if (typeof output !== 'string') return undefined;
    let value: unknown;
    try {
        value = JSON.parse(output);
    } catch {
        return undefined;
    }
    if (!isRecord(value) || (typeof value.exitCode === 'number' && value.exitCode !== 0)) return undefined;
    if ('ok' in value && 'result' in value) {
        if (value.ok !== true || !isRecord(value.result)) return undefined;
        value = value.result;
    }
    if (!isRecord(value) || (value.ok === false && !Array.isArray(value.errors))) return undefined;
    const checked =
        workflowList && Array.isArray(value.runs)
            ? {
                  ...value,
                  runs: value.runs.map(run => {
                      if (!isRecord(run) || typeof run.error !== 'string') return run;
                      const { error: _error, ...rest } = run;
                      return rest;
                  }),
              }
            : value;
    if (containsError(checked)) return undefined;
    return value;
}
