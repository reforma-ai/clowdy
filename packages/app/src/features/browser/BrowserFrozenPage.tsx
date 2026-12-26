import { fitViewport } from '../../bridge/browserDevices';
import styles from './BrowserFrozenPage.module.css';

import type { FrozenPage } from './pageFreezer';

/**
 * The page as it was when something covered it, drawn where the native page is: a menu, a tooltip or a dialog goes over it as it goes over any other part of the window.
 * It is for the eye only and takes no pointer or focus.
 */
export function BrowserFrozenPage({ page: { image, area, viewport } }: { page: FrozenPage }) {
    const fit = viewport ? fitViewport(viewport, area) : { x: 0, y: 0, width: area.width, height: area.height };
    // The normal page meets the toolbar with square top corners. Emulation uses a 1px radius on all corners.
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
                src={image}
                alt=""
                draggable={false}
                style={{ left: fit.x, top: fit.y, width: fit.width, height: fit.height }}
            />
        </div>
    );
}
