import { useRef } from 'react';

import type { PressEvent } from 'react-aria-components';

/** Distinguish dragging across a chip's text from a press, including a click after an earlier selection. */
export function useSelectionPress() {
    const start = useRef<{ x: number; y: number; text: string } | undefined>(undefined);

    return {
        onPressStart: (event: PressEvent) => {
            start.current = {
                x: event.x,
                y: event.y,
                text: event.target.ownerDocument.getSelection()?.toString() ?? '',
            };
        },
        isSelectionPress: (event: PressEvent) => {
            if (event.pointerType !== 'mouse') return false;
            const selection = event.target.ownerDocument.getSelection();
            const initial = start.current;

            return (
                !!selection &&
                !selection.isCollapsed &&
                selection.containsNode(event.target, true) &&
                !!initial &&
                (Math.abs(event.x - initial.x) > 2 ||
                    Math.abs(event.y - initial.y) > 2 ||
                    selection.toString() !== initial.text)
            );
        },
    };
}
