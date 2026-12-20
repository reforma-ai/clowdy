import { Message } from '@clowdy/icons/14';

import { ProviderIcon } from '../settings/providers/ProviderIcon';

/** The mark of the agent a chat runs on: the provider's own or a generic ring, with a speech bubble when no agent is known. */
export function AgentMark({ engine, size = 14 }: { engine: string | undefined; size?: number }) {
    if (engine === undefined) return <Message width={size} height={size} />;

    return <ProviderIcon agentId={engine} size={size} data-provider={engine} />;
}
