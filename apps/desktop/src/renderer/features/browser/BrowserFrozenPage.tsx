import { fitViewport } from '../../../shared/browserDevices';
import styles from './BrowserFrozenPage.module.css';

import type { BrowserViewport } from '../../../shared/browserDevices';
import type { FrozenPage } from './pageFreezer';

interface BrowserFrozenPageProps {
    page: FrozenPage;
    /** The area the page was drawn in when it was taken, in pixels: the picture keeps it whatever the panel does while it is shown. */
    area: { width: number; height: number };
    /** The size the page was drawn at, which places it in the area as the native view was placed. */
    viewport: BrowserViewport | undefined;
}

/**
 * The page as it was when something covered it, drawn where the native page is: a menu, a tooltip or a dialog goes over it as it goes over any other part of the window.
 * It is for the eye only and takes no pointer or focus.
 */
export function BrowserFrozenPage({ page, area, viewport }: BrowserFrozenPageProps) {
    const fit = viewport ? fitViewport(viewport, area) : { x: 0, y: 0, width: area.width, height: area.height };
    // The normal page meets the toolbar with square top corners; emulated pages have square corners all around.
    const square = fit.y === 0;

    return (
        <div
            className={styles.area}
            style={{ width: area.width, height: area.height }}
            aria-hidden="true"
            data-frozen-page
        >
            <img
                className={styles.image}
                data-square-top={square || undefined}
                data-emulated={!!viewport || undefined}
                src={page.image}
                alt=""
                draggable={false}
                style={{ left: fit.x, top: fit.y, width: fit.width, height: fit.height }}
            />
        </div>
    );
}
