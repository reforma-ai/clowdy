import { Button } from '@clowdy/components/Button';
import { toast } from '@clowdy/components/Toast';
import { errorMessage } from '@clowdy/lib';
import { useRef, useState } from 'react';

import { useRootStore } from '../../stores';
import { createRepository } from './createRepository';

import type { PlaceFacts } from './gitFacts';

/** The words of the button and of the toast that says it failed, in one place so the view and its tests say the same words. */
export const CREATE_REPOSITORY_TEXT = {
    action: 'Create repository',
    failed: "Couldn't create the repository",
} as const;

/**
 * The offer under "Not a git repository": makes the place's folder a repository (`createRepository`), which the tab then shows in its normal state. The button is pending while the daemon works, and a
 * second press meanwhile does nothing. A failure is a toast with the daemon's reason, and the button is there again for another try, unless the facts then say the folder is a repository after all.
 */
export function CreateRepositoryButton({ facts }: { facts: PlaceFacts }) {
    const { transport } = useRootStore();
    const [pending, setPending] = useState(false);
    const running = useRef(false);

    const create = async () => {
        if (running.current) return;

        running.current = true;
        setPending(true);

        try {
            await createRepository(facts, transport);
        } catch (error) {
            toast.error({ title: CREATE_REPOSITORY_TEXT.failed, message: errorMessage(error) });
        } finally {
            running.current = false;
            setPending(false);
        }
    };

    return (
        <Button color="primary" size="sm" isPending={pending} onPress={create}>
            {CREATE_REPOSITORY_TEXT.action}
        </Button>
    );
}
