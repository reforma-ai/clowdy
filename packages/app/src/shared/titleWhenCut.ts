import type { PointerEvent } from 'react';

const isCut = (element: Element) => element.scrollWidth > element.clientWidth + 1;

/** For `onPointerEnter` of a line that may end with an ellipsis: hover tells the whole text only when the line, or a part of it, is cut. A line that fits has nothing more to tell. */
export const titleWhenCut =
    (text: string) =>
    ({ currentTarget }: PointerEvent<HTMLElement>): void => {
        if (isCut(currentTarget) || [...currentTarget.children].some(isCut)) currentTarget.title = text;
        else currentTarget.removeAttribute('title');
    };
