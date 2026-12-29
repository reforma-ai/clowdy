import { Button } from '@clowdy/components/Button';
import { Hotkey } from '@clowdy/components/Hotkey';
import { Separator } from '@clowdy/components/Separator';
import * as m from '@clowdy/i18n/messages';
import { NewChat, Reply } from '@clowdy/icons/14';
import {
    type MouseEvent,
    type RefObject,
    useCallback,
    useEffect,
    useId,
    useLayoutEffect,
    useRef,
    useState,
} from 'react';
import { createPortal } from 'react-dom';

import { commandPresses, useCommands, useHotkeyScope } from '../hotkeys';
import styles from './SelectionReply.module.css';
import {
    pinnedEdge,
    placeToolbar,
    readSelection,
    type SelectedText,
    sameSelection,
    type ToolbarSide,
    toolbarSide,
    visibleBounds,
} from './selectedMessage';
import { selectionReplyCommand } from './selectionReplyCommand';

export interface SelectionReplyProps {
    /** The element that holds the messages: only a selection inside one of its messages is offered. Another list on the page has its own. */
    scope: RefObject<HTMLElement | null>;
    /** How much of the bottom of `scope` the message box covers, in px. */
    bottomInset?: number;
    /** Reply: called with the selected words as they are drawn. The caller quotes them and moves the focus. */
    onReply: (text: string) => void;
    onSideChat?: (itemId: string, text: string) => void;
}

/**
 * A floating Reply button over the words the person selected inside one message of the list. One set of listeners on the document serves the whole list, and
 * the selection is read once per frame, so a drag and a key held down cost one read each frame at most. The button is hidden while a mouse button is down (it
 * shows when the button is released, on the selection that is then there), and goes on Escape and when the selection is gone or no longer inside one message.
 * It goes with the words as the list scrolls and stops at the edge of the part of the window the list shows in. For a selection made with a finger it has a
 * fixed place in the list instead (`pinnedEdge`), since the system draws its own menu at the words. A press on it takes neither the focus nor the selection, so the words are
 * still selected when it acts. It quotes what is drawn, not the Markdown it came from: a part of a message cannot be traced back to its source, so a whole
 * message is quoted from its row instead.
 */
export function SelectionReply({ scope, bottomInset = 0, onReply, onSideChat }: SelectionReplyProps) {
    const [selected, setSelected] = useState<SelectedText | null>(null);
    /** The last press on the page was a finger's or a pen's, so the system shows its own menu over a selection. */
    const [isTouch, setIsTouch] = useState(() => window.matchMedia?.('(pointer: coarse)').matches ?? false);
    const box = useRef<HTMLDivElement>(null);
    /** The side of the words the box is on, kept while they scroll so that it does not jump over them. */
    const side = useRef<ToolbarSide>(undefined);
    const hotkeyScope = `selection-reply-${useId()}`;
    const reply = (text: string) => {
        scope.current?.ownerDocument.getSelection()?.removeAllRanges();
        setSelected(null);
        onReply(text);
    };
    const command = selectionReplyCommand(hotkeyScope, () => {
        const current = readSelection(scope.current);

        if (current) reply(current.text);
    });

    useHotkeyScope(hotkeyScope, undefined, !!selected);
    useCommands(
        hotkeyScope,
        [{ ...command, when: () => !!selected && !!readSelection(scope.current) }],
        undefined,
        !!selected
    );

    /** Puts the box where the selection is now. The box is as big as its text and its font make it, so it is placed once it is drawn. */
    const place = useCallback(() => {
        const element = box.current;
        const list = scope.current;
        const at = element && readSelection(list);

        if (!element || !list || !at) return;

        const size = { width: element.offsetWidth, height: element.offsetHeight };
        const within = visibleBounds(list, bottomInset);

        if (isTouch) {
            element.dataset.edge = pinnedEdge(at, size.height, within);
            return;
        }

        side.current ??= toolbarSide(at, size.height, within);

        const { left, top } = placeToolbar(at, size, within, side.current);

        element.style.left = `${left}px`;
        element.style.top = `${top}px`;
    }, [scope, bottomInset, isTouch]);

    useEffect(() => {
        const document = scope.current?.ownerDocument;
        const window = document?.defaultView;
        if (!document || !window) return;
        let frame = 0;
        let pressed = false;

        const read = () => {
            frame = 0;

            const next = pressed ? null : readSelection(scope.current);

            setSelected(current => (sameSelection(current, next) ? current : next));
        };
        const schedule = () => {
            frame ||= requestAnimationFrame(read);
        };
        const hide = () => {
            cancelAnimationFrame(frame);
            frame = 0;
            setSelected(null);
        };
        const onPointerDown = (event: PointerEvent) => {
            // A press on the button itself acts on the selection that is there.
            if (box.current?.contains(event.target as Node)) return;

            const byMouse = event.pointerType !== 'touch' && event.pointerType !== 'pen';

            setIsTouch(!byMouse);
            // A finger that scrolls or moves an end of the selection keeps it, and one that drops it is told by `selectionchange`.
            if (!byMouse) return;

            pressed = event.button === 0;
            hide();
        };
        const onPointerEnd = () => {
            pressed = false;
            schedule();
        };
        const onSelectionChange = () => {
            if (!pressed) schedule();
        };
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key === 'Escape') hide();
        };

        // Capture: a press may be stopped by what it lands on.
        document.addEventListener('pointerdown', onPointerDown, true);
        document.addEventListener('pointerup', onPointerEnd, true);
        document.addEventListener('pointercancel', onPointerEnd, true);
        document.addEventListener('dragend', onPointerEnd, true);
        document.addEventListener('selectionchange', onSelectionChange);
        document.addEventListener('keydown', onKeyDown);

        return () => {
            cancelAnimationFrame(frame);
            document.removeEventListener('pointerdown', onPointerDown, true);
            document.removeEventListener('pointerup', onPointerEnd, true);
            document.removeEventListener('pointercancel', onPointerEnd, true);
            document.removeEventListener('dragend', onPointerEnd, true);
            document.removeEventListener('selectionchange', onSelectionChange);
            document.removeEventListener('keydown', onKeyDown);
        };
    }, [scope]);

    // Before the browser paints a selection that is new.
    useLayoutEffect(() => {
        if (!selected) return;

        side.current = undefined;
        place();
    }, [selected, place]);

    const isShown = selected !== null;

    // At once, not in the next frame: the box would trail behind the words. Capture, since a scroll does not bubble.
    useEffect(() => {
        const document = scope.current?.ownerDocument;
        const window = document?.defaultView;
        if (!isShown || !document || !window) return;

        document.addEventListener('scroll', place, true);
        window.addEventListener('resize', place);

        return () => {
            document.removeEventListener('scroll', place, true);
            window.removeEventListener('resize', place);
        };
    }, [isShown, place, scope]);

    if (!selected) return null;

    const toolbar = (
        // The press of the mouse is what moves the focus and clears the selection; the button's own press handling still sees it.
        <div
            ref={box}
            className={styles.box}
            role="toolbar"
            data-selection-toolbar={isTouch ? 'pinned' : 'floating'}
            aria-label={m.desktop_conversation_selected_text()}
            onMouseDownCapture={(event: MouseEvent) => event.preventDefault()}
        >
            <Button
                variant="filling"
                size={isTouch ? 'sm' : 'xs'}
                preventFocusOnPress
                onPress={() => {
                    // Clear before the caller moves focus, so clearing cannot take the composer's caret.
                    reply(selected.text);
                }}
            >
                <Reply />
                {m.desktop_conversation_reply()}
                <Hotkey hotkey={commandPresses(command)[0]} />
            </Button>
            {onSideChat && selected.itemId && (
                <>
                    <Separator orientation="vertical" spacing="xs" aria-hidden="true" />
                    <Button
                        variant="filling"
                        size={isTouch ? 'sm' : 'xs'}
                        preventFocusOnPress
                        onPress={() => {
                            scope.current?.ownerDocument.getSelection()?.removeAllRanges();
                            setSelected(null);
                            onSideChat(selected.itemId!, selected.text);
                        }}
                    >
                        <NewChat />
                        {m.desktop_open_in_ask()}
                    </Button>
                </>
            )}
        </div>
    );

    // In its fixed place it is part of the list, and slides away with it.
    return isTouch ? toolbar : createPortal(toolbar, scope.current?.ownerDocument.body ?? document.body);
}
