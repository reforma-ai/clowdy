import { makeAutoObservable } from 'mobx';

/** The page in the preview at most: small, 16 by 10, as a page of the panel usually is. */
export const PREVIEW_WIDTH = 144;
export const PREVIEW_HEIGHT = 90;

/** What main draws a preview page at before the panel has been on show in this window (its `PREVIEW_FALLBACK_AREA`). */
const FALLBACK_AREA = { width: 1280, height: 800 };

class BrowserPreviewRoute {
    /** The last visible panel area, used to preserve the page aspect ratio. */
    panelArea: { width: number; height: number } | null = null;
    constructor() {
        makeAutoObservable(this);
    }

    setPanelArea(area: { width: number; height: number }): void {
        if (this.panelArea?.width !== area.width || this.panelArea?.height !== area.height) this.panelArea = area;
    }

    /** Forgets everything: for tests. */
    reset(): void {
        this.panelArea = null;
    }
}

export const browserPreviewRoute = new BrowserPreviewRoute();

const COMPACT_ASPECT = PREVIEW_WIDTH / PREVIEW_HEIGHT;

/** Aspect ratio for the docked preview stage: at least 16:10 so tall panels don't push the Info footer too high, or wider when the page itself is wider. */
export function dockedStageAspectRatio(viewport: { width: number; height: number } | undefined): number {
    const page = viewport ?? browserPreviewRoute.panelArea ?? FALLBACK_AREA;
    if (page.width <= 0 || page.height <= 0) return COMPACT_ASPECT;
    return Math.max(page.width / page.height, COMPACT_ASPECT);
}

/**
 * The size of the page's frame in the preview: the page keeps the shape it has in the panel (or the size chosen for it), fitted into 144 by 90, so a tall panel gives a
 * tall, narrow frame rather than a strip in a wide box. Main fits the page into these bounds the same way.
 */
export function previewFrame(viewport: { width: number; height: number } | undefined): {
    width: number;
    height: number;
} {
    const page = viewport ?? browserPreviewRoute.panelArea ?? FALLBACK_AREA;
    if (page.width <= 0 || page.height <= 0) return { width: PREVIEW_WIDTH, height: PREVIEW_HEIGHT };
    // As main's fit: a page smaller than the box is not drawn larger.
    const scale = Math.min(1, PREVIEW_WIDTH / page.width, PREVIEW_HEIGHT / page.height);
    return {
        width: Math.min(PREVIEW_WIDTH, Math.max(1, Math.round(page.width * scale))),
        height: Math.min(PREVIEW_HEIGHT, Math.max(1, Math.round(page.height * scale))),
    };
}
