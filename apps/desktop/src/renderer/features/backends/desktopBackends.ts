import type { BackendsBridge } from '../../../shared/backends';

/**
 * The window's bridge to the collaboration backends. `DesktopBridge` gains `backends` with the main process' side of this slice;
 * until every build has it, the bridge is read through a narrow type, and a window without one (a plain browser page) has none.
 */
export function desktopBackends(desktop: unknown = window.desktop): BackendsBridge | undefined {
    return (desktop as { backends?: BackendsBridge } | undefined)?.backends;
}
