import { toast } from '@clowdy/components/Toast';
import { errorMessage } from '@clowdy/lib';
import { useRef, useState } from 'react';

import { usePlaceTransport } from '../../daemon/usePlaceTransport';
import { CREATE_REPOSITORY_TEXT } from './changesActions';
import { createRepository } from './createRepository';

import type { PlaceFacts } from './gitFacts';

/**
 * Makes the place's folder a repository on `create` (`createRepository`), which the tab then shows in its normal state. `creating` is true while the daemon works, and a second `create` meanwhile
 * does nothing. A failure is a toast with the daemon's reason, and the sync button offers it again, unless the facts then say the folder is a repository after all.
 */
export function useCreateRepository(facts: PlaceFacts): { creating: boolean; create: () => Promise<void> } {
    const transport = usePlaceTransport();
    const [creating, setCreating] = useState(false);
    const running = useRef(false);

    const create = async () => {
        if (running.current) return;

        running.current = true;
        setCreating(true);

        try {
            await createRepository(facts, transport);
        } catch (error) {
            toast.error({ title: CREATE_REPOSITORY_TEXT.failed, message: errorMessage(error) });
        } finally {
            running.current = false;
            setCreating(false);
        }
    };

    return { creating, create };
}
