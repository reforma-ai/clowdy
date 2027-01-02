import { Button } from '@clowdy/components/Button';
import { Hotkey } from '@clowdy/components/Hotkey';
import * as m from '@clowdy/i18n/messages';
import { Message } from '@clowdy/icons/14';
import { writeClipboardText } from '@clowdy/lib/clipboard';
import { openExternalUrl } from '@clowdy/lib/externalLink';
import { usesScreenKeyboard } from '@clowdy/lib/screenKeyboard';
import { TERMINAL_SCROLLBACK } from '@clowdy/protocol';
import { FitAddon } from '@xterm/addon-fit';
import { Unicode11Addon } from '@xterm/addon-unicode11';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { WebglAddon } from '@xterm/addon-webgl';
import { Terminal as XTerm } from '@xterm/xterm';
import { createElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';

import { PREFERRED_BROWSER_TARGET } from '../../bridge/browser';
import { attachTouchWheel } from '../../gestures/touchWheel';
import { hotkeys } from '../../hotkeys/registry';
import { isAppShortcut, shellSequence } from './shellKeys';
import styles from './TerminalView.module.css';
import { type BufferSelection, type QuotedRows, quoteButtonPlace, selectedBufferRows } from './terminalSelection';
import { terminalTheme } from './terminalTheme';

import type { TerminalScreen } from '@clowdy/protocol';
import type { TerminalStream } from '../../daemon/terminalStream';
import type { Transport } from '../../daemon/transport';
import type { TerminalSession, TerminalViewHandle } from './TerminalsStore';

/** Lets a drag of the panel edge settle before the shell learns its size. */
const RESIZE_DEBOUNCE_MS = 100;

/** The fewest cells a host may hold to be fitted to: below it the host is still being laid out. */
const MIN_FIT_COLS = 10;
const MIN_FIT_ROWS = 3;

/** RIS: a full reset in the stream itself, so it lands after the output that was written before it and wipes it, instead of racing with it. */
const RESET = '\x1bc';

const isDark = () => document.documentElement.classList.contains('dark');

/** Font and colors: the font from the host's computed style, so the tab's CSS module owns the look, and the colors from the plate behind it. */
function xtermOptions(host: HTMLElement): ConstructorParameters<typeof XTerm>[0] {
    const style = getComputedStyle(host);

    return {
        cursorBlink: true,
        scrollback: TERMINAL_SCROLLBACK,
        allowProposedApi: true,
        fontFamily: style.fontFamily || 'monospace',
        fontSize: Number.parseFloat(style.fontSize) || 12,
        lineHeight: 1.2,
        // Sets the scrollbar track width (default 14); the tab's CSS paints a thinner thumb inside it.
        overviewRuler: { width: 8 },
        theme: terminalTheme(style, isDark()),
    };
}

export interface TerminalViewOptions {
    allowLinks?: boolean;
    transport: Pick<Transport, 'openTerminal'>;
    /** The daemon no longer has the terminal. */
    onGone: () => void;
}

/**
 * One terminal on screen. It owns a single xterm for the life of the session, so the scrollback survives a switch of tab or panel: React only moves the xterm's
 * element between hosts. It also owns the session's stream: the daemon starts it with the screen as it is, which the xterm takes in place of what it showed, so
 * a reload, a reconnect and a first look are all the same thing here.
 */
export class TerminalView implements TerminalViewHandle {
    readonly #session: TerminalSession;
    readonly #options: TerminalViewOptions;
    #xterm: XTerm | undefined;
    #fit: FitAddon | undefined;
    #host: HTMLElement | undefined;
    #stream: TerminalStream | undefined;
    #openLinkInPanel: ((uri: string) => boolean) | undefined;
    #resizeTimer: ReturnType<typeof setTimeout> | undefined;
    #disposed = false;
    /** Set while a message box can take a quote. Absent, and the selection offers nothing, so Mod-i is not taken either. */
    #quote: ((selected: QuotedRows) => boolean) | undefined;
    #quoteButton: { host: HTMLElement; root: Root } | undefined;
    /** A drag is still choosing the words: the button waits until the mouse is let go. */
    #selecting = false;

    constructor(session: TerminalSession, options: TerminalViewOptions) {
        this.#session = session;
        this.#options = options;
    }

    /** Puts the xterm into `host`, making it (and opening the stream) on first use, and sizes it to the host. */
    mount(host: HTMLElement): void {
        if (this.#disposed) return;

        this.#host = host;

        if (this.#xterm) {
            if (this.#xterm.element && this.#xterm.element.parentElement !== host) host.append(this.#xterm.element);

            // The colors may have changed while the terminal was off screen.
            this.syncTheme();
            this.fit();
            this.#xterm.refresh(0, this.#xterm.rows - 1);
        } else {
            this.#create(host);
        }

        // A drawn keyboard waits for a tap: it would come up for a terminal that is only passed by.
        if (!usesScreenKeyboard()) this.#xterm?.focus();
        this.#syncQuote();
    }

    focus(): void {
        if (this.#host) this.#xterm?.focus();
    }

    /** The panel that currently shows the terminal can route device-local links. */
    setOpenLinkInPanel(open: ((uri: string) => boolean) | undefined): void {
        this.#openLinkInPanel = open;
    }

    /** Leaves the host and takes the xterm's element along. */
    unmount(): void {
        this.#openLinkInPanel = undefined;
        this.#quoteButton?.host.remove();
        this.#host = undefined;
        this.#xterm?.element?.remove();
    }

    /**
     * Offers Add to chat for a selection, the button and Mod-i, or nothing when `quote` is absent (no message box is mounted). `quote` returns whether it took
     * the words; a selection it took is cleared.
     */
    setAddToChat(quote: ((selected: QuotedRows) => boolean) | undefined): void {
        this.#quote = quote;
        this.#syncQuote();
    }

    /** Fits the xterm to its host and tells the shell the new size; a hidden (0×0) host is ignored. */
    fit(): void {
        const host = this.#host;

        if (this.#disposed || !host || !this.#xterm || !this.#fit || host.clientWidth === 0 || host.clientHeight === 0)
            return;

        const size = this.#fit.proposeDimensions();

        if (!size || !Number.isFinite(size.cols) || !Number.isFinite(size.rows)) return;

        const { cols, rows } = size;

        // A host this small is not laid out yet (the panel is opening, the element was just moved into it): fitting to it would reflow the screen into a
        // sliver, and growing it back does not bring the line the cursor is on back.
        if (cols < MIN_FIT_COLS || rows < MIN_FIT_ROWS) return;

        if (cols === this.#xterm.cols && rows === this.#xterm.rows) return;

        this.#xterm.resize(cols, rows);
        this.#syncQuote();
        clearTimeout(this.#resizeTimer);
        this.#resizeTimer = setTimeout(() => this.#stream?.resize(cols, rows), RESIZE_DEBOUNCE_MS);
    }

    /** Re-reads the colors of the plate, after the window changed between light and dark. */
    syncTheme(): void {
        if (this.#xterm && this.#host)
            this.#xterm.options.theme = terminalTheme(getComputedStyle(this.#host), isDark());
    }

    dispose(): void {
        this.#disposed = true;
        clearTimeout(this.#resizeTimer);
        this.#xterm?.element?.removeEventListener('mousedown', this.#onMouseDown);
        document.removeEventListener('mouseup', this.#onMouseUp);
        this.#dropQuote();
        this.#stream?.close();
        this.#xterm?.dispose();
        this.#stream = undefined;
        this.#xterm = undefined;
    }

    #create(host: HTMLElement): void {
        const xterm = new XTerm({
            ...xtermOptions(host),
            // Links a program marks itself (OSC 8).
            linkHandler: { activate: (event, uri) => this.#openLink(event, uri) },
        });
        const fit = new FitAddon();

        xterm.loadAddon(fit);
        xterm.loadAddon(new Unicode11Addon());
        xterm.unicode.activeVersion = '11';
        xterm.loadAddon(new WebLinksAddon((event, uri) => this.#openLink(event, uri)));
        xterm.attachCustomKeyEventHandler(event => this.#handleKey(xterm, event));
        xterm.onSelectionChange(() => this.#syncQuote());
        xterm.onScroll(() => this.#syncQuote());
        xterm.open(host);
        xterm.element?.addEventListener('mousedown', this.#onMouseDown);
        if (xterm.element) attachTouchWheel(xterm.element);
        document.addEventListener('mouseup', this.#onMouseUp);
        this.#loadWebgl(xterm);
        xterm.onData(data => void this.#stream?.write(data));
        this.#xterm = xterm;
        this.#fit = fit;
        this.#syncInput();
        this.fit();

        this.#stream = this.#options.transport.openTerminal(this.#session.id, {
            onScreen: screen => this.#showScreen(screen),
            onOutput: data => this.#xterm?.write(data),
            onBusy: busy => this.#session.update({ busy }),
            onExit: code => this.#showExit(code),
            onStatus: status => {
                this.#session.setStatus(status);
                this.#syncInput();
            },
            onGone: () => this.#options.onGone(),
        });
    }

    /** The daemon's picture of the screen replaces everything shown, at the size the shell has; then the xterm is fitted to its host, which tells the shell if that is another size. */
    #showScreen(screen: TerminalScreen): void {
        const xterm = this.#xterm;

        if (!xterm) return;

        this.#session.update({
            cols: screen.cols,
            rows: screen.rows,
            state: screen.state,
            exitCode: screen.exitCode,
            busy: Boolean(screen.busy),
        });
        xterm.resize(screen.cols, screen.rows);
        xterm.write(RESET + screen.screen, () => {
            if (screen.state === 'exited') this.#writeExitLine(screen.exitCode);

            this.#syncInput();
            this.fit();
        });
    }

    #showExit(code: number): void {
        this.#session.update({ state: 'exited', exitCode: code, busy: false });
        this.#writeExitLine(code);
        this.#syncInput();
    }

    #writeExitLine(code: number | undefined): void {
        this.#xterm?.write(`\r\n\x1b[2m[Process exited with code ${code ?? '?'}]\x1b[0m\r\n`);
    }

    /** Typing while the shell is gone or the stream is down would be lost, so the terminal refuses it. */
    #syncInput(): void {
        if (this.#xterm) this.#xterm.options.disableStdin = !this.#session.isRunning || this.#session.status !== 'open';
    }

    /** WebGL draws fast output much faster; on a lost context xterm falls back to its DOM renderer. */
    #loadWebgl(xterm: XTerm): void {
        try {
            const webgl = new WebglAddon();

            webgl.onContextLoss(() => webgl.dispose());
            xterm.loadAddon(webgl);
        } catch {
            // The DOM renderer stays.
        }
    }

    /** Device-local links can open in the panel directly; other links use Cmd/Ctrl+click. */
    #openLink(event: MouseEvent, uri: string): void {
        if (this.#options.allowLinks === false) return;
        if (this.#openLinkInPanel?.(uri)) return;
        if (hotkeys.platform === 'darwin' ? event.metaKey : event.ctrlKey)
            openExternalUrl(uri, { target: PREFERRED_BROWSER_TARGET });
    }

    /** `false` keeps xterm from handling the key. */
    #handleKey(xterm: XTerm, event: KeyboardEvent): boolean {
        if (this.#isAddToChatKey(event) && this.#readSelection()) {
            event.preventDefault();
            this.#addToChat();

            return false;
        }

        // The app's own keys go on to the window's hotkeys.
        if (isAppShortcut(event, hotkeys.platform)) return false;

        const sequence = shellSequence(event, hotkeys.platform);

        if (sequence !== undefined) {
            event.preventDefault();
            xterm.input(sequence);

            return false;
        }

        if (event.type !== 'keydown' || hotkeys.platform === 'darwin' || event.altKey || !event.ctrlKey) return true;

        // Off Mac, Ctrl+C copies a selection (else it is ^C), Ctrl+Shift+C always copies, and Ctrl+V lets the browser paste.
        if (event.code === 'KeyC' && (event.shiftKey || xterm.hasSelection())) {
            event.preventDefault();

            if (xterm.hasSelection()) {
                void writeClipboardText(xterm.getSelection());
                xterm.clearSelection();
            }

            return false;
        }

        return event.code !== 'KeyV';
    }

    #onMouseDown = (event: MouseEvent): void => {
        if (event.button !== 0) return;

        this.#selecting = true;
        this.#syncQuote();
    };

    #onMouseUp = (): void => {
        if (!this.#selecting) return;

        this.#selecting = false;
        this.#syncQuote();
    };

    /** Mod-i: ⌘I on a Mac, Ctrl+I elsewhere. */
    #isAddToChatKey(event: KeyboardEvent): boolean {
        if (event.type !== 'keydown' || event.code !== 'KeyI' || event.altKey || event.shiftKey || !this.#quote)
            return false;

        return hotkeys.platform === 'darwin' ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
    }

    #readSelection(): QuotedRows | undefined {
        const range = this.#xterm?.getSelectionPosition();

        if (!this.#xterm || !range) return undefined;

        return selectedBufferRows(index => this.#xterm?.buffer.active.getLine(index) ?? undefined, range);
    }

    #addToChat(): void {
        const selected = this.#readSelection();

        if (!selected || !this.#quote?.(selected)) return;

        this.#xterm?.clearSelection();
        this.#syncQuote();
    }

    #syncQuote(): void {
        const range = this.#xterm?.getSelectionPosition();
        const show =
            Boolean(this.#quote) && !this.#selecting && range !== undefined && this.#readSelection() !== undefined;

        if (!show || !this.#host) {
            this.#quoteButton?.host.remove();

            return;
        }

        const button = this.#quoteButton ?? this.#createQuoteButton(this.#host);

        // A detached button has no size, so it is in the host before it is measured. The end of the selection may be scrolled out of the screen.
        if (button.host.parentElement !== this.#host) this.#host.append(button.host);

        const place = this.#quotePlace(button.host, range);

        if (!place) {
            button.host.remove();

            return;
        }

        button.host.style.left = `${place.left}px`;
        button.host.style.top = `${place.top}px`;
    }

    #createQuoteButton(parent: HTMLElement): { host: HTMLElement; root: Root } {
        const host = document.createElement('div');
        const root = createRoot(host);

        host.className = styles.quote;
        // Off the screen until the place is known, so it does not flash in the corner.
        host.style.left = '-9999px';
        // The press would move the focus and clear the selection before the button acts.
        host.addEventListener('mousedown', event => event.preventDefault());
        parent.append(host);
        // The place needs the button's size, which it has only once it is drawn.
        flushSync(() => {
            root.render(
                createElement(
                    Button,
                    {
                        variant: 'filling',
                        size: 'sm',
                        preventFocusOnPress: true,
                        'aria-label': m.desktop_workspace_add_to_chat(),
                        onPress: () => this.#addToChat(),
                    },
                    createElement(Message),
                    'Add to chat',
                    createElement(Hotkey, { hotkey: ['mod', 'i'] })
                )
            );
        });
        this.#quoteButton = { host, root };

        return this.#quoteButton;
    }

    /** The button's box inside the host, or nothing when the screen or the selection's end is not on show. */
    #quotePlace(button: HTMLElement, range: BufferSelection): { left: number; top: number } | undefined {
        const grid = this.#screenGrid();

        if (!grid) return undefined;

        const place = quoteButtonPlace({
            startY: range.start.y,
            endX: range.end.x,
            endY: range.end.y,
            viewportY: this.#xterm?.buffer.active.viewportY ?? 0,
            cols: grid.cols,
            rows: grid.rows,
            cellWidth: grid.cellWidth,
            cellHeight: grid.cellHeight,
            buttonWidth: button.offsetWidth,
            buttonHeight: button.offsetHeight,
        });

        if (!place) return undefined;

        return { left: grid.originX + place.left, top: grid.originY + place.top };
    }

    /** The painted grid, measured from its canvas, and where that canvas sits inside the host. */
    #screenGrid():
        | { originX: number; originY: number; cellWidth: number; cellHeight: number; cols: number; rows: number }
        | undefined {
        const host = this.#host;
        const xterm = this.#xterm;
        const screen = xterm?.element?.querySelector('.xterm-screen');

        if (!host || !xterm || !screen || xterm.cols < 1 || xterm.rows < 1) return undefined;

        let canvas: HTMLCanvasElement | undefined;

        for (const node of screen.querySelectorAll('canvas')) {
            if (!canvas || node.clientWidth > canvas.clientWidth) canvas = node;
        }

        if (!canvas || canvas.clientWidth < 1 || canvas.clientHeight < 1) return undefined;

        const hostBox = host.getBoundingClientRect();
        const box = canvas.getBoundingClientRect();

        return {
            originX: box.left - hostBox.left,
            originY: box.top - hostBox.top,
            cellWidth: box.width / xterm.cols,
            cellHeight: box.height / xterm.rows,
            cols: xterm.cols,
            rows: xterm.rows,
        };
    }

    #dropQuote(): void {
        const button = this.#quoteButton;

        this.#quoteButton = undefined;
        button?.host.remove();

        if (button) queueMicrotask(() => button.root.unmount());
    }
}
