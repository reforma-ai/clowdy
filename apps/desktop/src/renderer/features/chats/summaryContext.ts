import { OverlayTriggerStateContext } from '@clowdy/components/Popover';
import { createContext, use } from 'react';

/**
 * Where the plates are drawn: above the message box, on a surface of their own tucked under the box's corners, or in the summary popover, where the popover is the
 * surface and the rows are the summary's own (`SummaryRow`).
 */
export type ComposerBannerVariant = 'composer' | 'popover';

export const ComposerBannerVariantContext = createContext<ComposerBannerVariant>('composer');

/** Shuts the summary popover a plate stands in, for a press that opens something else beside it; above the message box there is nothing to shut. */
export function useCloseSummary(): () => void {
    const overlay = use(OverlayTriggerStateContext);

    return () => overlay?.close();
}
