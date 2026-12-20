import { Chip } from '@clowdy/components/Chip';

import { AgentMark } from '../features/agents/AgentMark';
import { isClaimRun } from '../features/backends/taskMapping';
import { useProjectUi } from '../stores';
import { useRunLabel } from './useRunLabel';

import type { Run } from '@clowdy/protocol';

export interface AgentChipProps {
    run: Pick<Run, 'id' | 'name' | 'summary' | 'origin'> & Partial<Pick<Run, 'engine'>>;
    /** What a press does. By default it opens the run in the Agents section. */
    onPress?: () => void;
    className?: string;
}

/** A run as a chip: the mark of the agent it runs on and how the person reads the run (`runLabel`: the chat's title, or a sub-agent's type). */
export function AgentChip({ run, onPress, className }: AgentChipProps) {
    const ui = useProjectUi();
    const label = useRunLabel()(run);

    return (
        <Chip
            className={className}
            icon={<AgentMark engine={run.engine} size={12} />}
            tooltip={label}
            // A claim names an agent on another machine: there is no run of this computer to open.
            onPress={onPress ?? (isClaimRun(run) ? undefined : () => ui.openRun(run.id))}
        >
            {label}
        </Chip>
    );
}
