/** Room between the card and what it stands beside, and between the card and the window edge. */
export const CARD_GAP = 8;

/**
 * Puts one card level with `target`, on the `side` of `frame` (the box the card stands beside), kept inside the window.
 * `slide` moves it from where it already is; the first placement, and a follow while a list scrolls, snaps.
 */
export function placeCard(
    card: HTMLElement,
    frame: HTMLElement,
    target: HTMLElement,
    side: 'left' | 'right' | 'top' | 'bottom',
    slide: boolean
) {
    const view = frame.ownerDocument.defaultView ?? window;
    const frameBox = frame.getBoundingClientRect();
    const targetBox = target.getBoundingClientRect();
    const height = card.offsetHeight;
    let top = targetBox.top + targetBox.height / 2 - height / 2;
    const max = view.innerHeight - CARD_GAP - height;

    top = Math.min(Math.max(top, CARD_GAP), Math.max(CARD_GAP, max));

    const instant = !slide || card.dataset.placed !== 'true';

    if (instant) card.style.transition = 'none';

    if (side === 'top' || side === 'bottom') {
        const left = targetBox.left + targetBox.width / 2 - card.offsetWidth / 2;
        const edge = view.innerWidth - CARD_GAP - card.offsetWidth;
        card.style.left = `${Math.max(CARD_GAP, Math.min(left, edge))}px`;
        card.style.top =
            side === 'top'
                ? `${Math.max(CARD_GAP, frameBox.top - CARD_GAP - height)}px`
                : `${Math.min(Math.max(CARD_GAP, frameBox.bottom + CARD_GAP), Math.max(CARD_GAP, max))}px`;
    } else card.style.top = `${top}px`;

    if (side === 'left') card.style.right = `${Math.max(CARD_GAP, view.innerWidth - frameBox.left + CARD_GAP)}px`;
    else if (side === 'right') {
        const edge = view.innerWidth - CARD_GAP - card.offsetWidth;

        card.style.left = `${Math.max(CARD_GAP, Math.min(frameBox.right + CARD_GAP, edge))}px`;
    }

    if (instant) {
        card.getBoundingClientRect();
        card.style.transition = '';
    }

    card.dataset.placed = 'true';
}
