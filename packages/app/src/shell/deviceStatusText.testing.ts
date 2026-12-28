import { toast } from '@clowdy/components/Toast';

/** What the toast of a device that is not ready says, or `undefined` while there is none. */
export const deviceStatusText = (): string | undefined =>
    toast.queue.visibleToasts.find(({ content }) => content.status)?.content.status?.getSnapshot();
