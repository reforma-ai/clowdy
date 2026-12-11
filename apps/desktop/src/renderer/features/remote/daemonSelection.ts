import type { DesktopBridge } from '../../../shared/bridge';

type Address = NonNullable<DesktopBridge['daemon']>;

/** Address/token rotation can reuse a transport only within the same trusted machine and mode. */
export function sameDaemonSelection(before: Address | undefined, after: Address): boolean {
    if (!before || before.mode !== after.mode) return false;
    const a = before.selection;
    const b = after.selection;
    if (!a || !b) return !a && !b && before.mode !== 'enrolled-http-sse';
    return (
        a.connectionId === b.connectionId &&
        a.backendId === b.backendId &&
        a.userId === b.userId &&
        a.machineId === b.machineId
    );
}
