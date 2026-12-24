import * as m from '@clowdy/i18n/messages';

import { useBusyTerminalCount } from '../terminal/useTerminalsStore';
import { isPlaceReady, panelPlace } from './currentPlace';
import { useActivePanelPlace } from './useChangesSummary';

export interface RailTerminal {
    /** Number of terminals running foreground commands in the active place. */
    busyCount: number;
    /** Green status dot and accessible description shown on the Terminal rail item. */
    dot: { tone: 'success'; label: string };
    /** Detail line shown in the Terminal rail tooltip. */
    detailLine: string;
}

/**
 * What the rail says about foreground commands running in the active place's Terminal tab, whether the tab is open or closed.
 */
export function useTerminalSummary(enabled = true): RailTerminal | undefined {
    const { root, binding, project, place } = useActivePanelPlace(enabled, panelPlace);
    const daemonConnected = !binding || binding.isLocal || binding.status === 'connected';
    const ready = Boolean(enabled && daemonConnected && project && place && isPlaceReady(place));
    const transport =
        binding?.transport ??
        (project && typeof root.transportFor === 'function'
            ? root.transportFor({ projectId: project.id, workspaceId: place?.workspace?.id })
            : undefined) ??
        root.transport;
    const busyCount = useBusyTerminalCount(transport, project?.id, place?.folder.id, place?.workspace?.id, ready);

    if (busyCount <= 0) return undefined;

    const label = m.desktop_terminal_running_commands({ count: busyCount });

    return {
        busyCount,
        dot: { tone: 'success', label },
        detailLine: label,
    };
}
