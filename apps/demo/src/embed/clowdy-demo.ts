/*
 * `<clowdy-demo>`: the demo for any page, with or without a framework. The app brings its own global styles and shortcuts, so it runs in a frame,
 * and this element loads the frame and fits it to the page. On a computer it does that by itself, after the page around it. On a phone it waits for a tap: the
 * app is a large download there, and starting it holds up the page.
 */

import icon from '../../../../assets/icon-light.svg?raw';

import type { DemoChat, DemoMessage, DemoView } from './messages';

/** The app's window at full size. A narrower page gets a smaller window as well as a smaller scale, so its text can still be read. */
const WINDOW = { width: 1440, smallest: 1024, height: 900, lowest: 720 };
const LARGEST_SHRINK = 1.3;
/** Below this width the frame shows the app as it is on a phone. */
const COMPACT_BELOW = 760;
const COMPACT_HEIGHT = 760;
/** The height of the invitation on a phone, before the app is there. */
const COVER_HEIGHT = 280;
/** A phone that has not got the app by then can be tapped again. */
const GIVE_UP_MS = 60_000;
/** The shorter side of the largest phones is below this, and that of tablets above. */
const PHONE_BELOW = 600;

const STYLES = `
:host { display: block; position: relative; overflow: hidden; border-radius: 12px; background: #f0eee9; contain: content; }
:host([hidden]) { display: none; }
iframe { position: absolute; inset: 0 auto auto 0; border: 0; transform-origin: 0 0; opacity: 0; transition: opacity 240ms ease; }
iframe[data-ready] { opacity: 1; }
@media (prefers-color-scheme: dark) { :host(:not([theme='light'])) { background: #1b1a18; } }
:host([theme='dark']) { background: #1b1a18; }
button { position: absolute; inset: 0; display: none; flex-direction: column; align-items: center; justify-content: center; gap: 20px; width: 100%; padding: 0; border: 0; background: none; color: #1b1a18; font: 500 16px/20px ui-sans-serif, system-ui, sans-serif; cursor: pointer; -webkit-tap-highlight-color: transparent; }
button[data-shown] { display: flex; }
button svg { width: 64px; height: 64px; }
button span { padding: 12px 20px; border-radius: 12px; background: #1b1a18; color: #fff; }
button:focus-visible span { outline: 2px solid currentColor; outline-offset: 2px; }
button[aria-busy='true'] span { animation: wait 1.2s ease-in-out infinite alternate; }
@keyframes wait { to { opacity: 0.5; } }
@media (prefers-color-scheme: dark) { :host(:not([theme='light'])) button span { background: #fff; color: #1b1a18; } }
:host([theme='dark']) button span { background: #fff; color: #1b1a18; }
@media (prefers-reduced-motion: reduce) { iframe { transition: none; } button[aria-busy='true'] span { animation: none; opacity: 0.6; } }
`;

const isPhone = () => matchMedia('(pointer: coarse)').matches && Math.min(screen.width, screen.height) < PHONE_BELOW;

/** Once the page around has loaded and has nothing else to do. */
async function pageIsReady(): Promise<void> {
    if (document.readyState !== 'complete')
        await new Promise(resolve => window.addEventListener('load', resolve, { once: true }));

    // Safari has no idle callback.
    await new Promise<unknown>(resolve =>
        'requestIdleCallback' in window ? requestIdleCallback(resolve, { timeout: 1000 }) : setTimeout(resolve, 200)
    );
}

export class ClowdyDemo extends HTMLElement {
    static readonly observedAttributes = ['theme', 'chat'];

    readonly #frame = document.createElement('iframe');
    /** The invitation on a phone. */
    readonly #cover = document.createElement('button');
    readonly #coverLabel = document.createElement('span');
    #width = 0;
    readonly #resize = new ResizeObserver(() => {
        // The height of a phone's window changes as its bars hide, which is no reason to move the page.
        if (this.clientWidth !== this.#width) this.#fit();
    });
    readonly #near = new IntersectionObserver(
        entries => {
            if (entries.some(entry => entry.isIntersecting)) void pageIsReady().then(() => this.#load());
        },
        { rootMargin: '600px' }
    );
    #isReady = false;
    #waiting: ReturnType<typeof setTimeout> | undefined;
    /** What was asked for while the frame was loading. */
    #wanted: ({ chat: string } & DemoView) | undefined;
    /** What `show` can open, once the demo has loaded (`ready`). */
    chats: readonly DemoChat[] = [];

    constructor() {
        super();

        const style = document.createElement('style');

        style.textContent = STYLES;
        this.#frame.allow = 'clipboard-write';
        this.#cover.type = 'button';
        this.#cover.innerHTML = icon;
        this.#cover.firstElementChild?.setAttribute('aria-hidden', 'true');
        this.#cover.append(this.#coverLabel);
        this.#cover.addEventListener('click', () => this.#load());
        this.attachShadow({ mode: 'open' }).append(style, this.#frame, this.#cover);
    }

    connectedCallback(): void {
        this.#frame.title = this.getAttribute('label') ?? 'Interactive demo of the Clowdy app';
        this.#resize.observe(this);
        this.#coverLabel.textContent = this.getAttribute('start-label') ?? 'Try the demo';
        this.#cover.toggleAttribute('data-shown', isPhone());
        if (!isPhone()) this.#near.observe(this);
        window.addEventListener('message', this.#listen);
        this.#fit();
    }

    disconnectedCallback(): void {
        this.#resize.disconnect();
        this.#near.disconnect();
        window.removeEventListener('message', this.#listen);
        // A frame that is put back into a page loads again.
        this.#isReady = false;
        this.#reset();
        this.#frame.removeAttribute('data-ready');
    }

    attributeChangedCallback(name: string, before: string | null, value: string | null): void {
        if (before === value) return;
        if (name === 'theme') this.#send({ type: 'clowdy-demo:theme', theme: value ?? 'system' });
        else if (value) this.show(value);
    }

    /** Opens a chat of the scenario, with a tab of the side panel or a page of Settings, for a button of the page. `chats` has the ids. */
    show(chat: string, view: DemoView = {}): void {
        if (this.#isReady) this.#send({ type: 'clowdy-demo:show', chat, ...view });
        else {
            this.#wanted = { chat, ...view };
            // On a phone nothing else starts it.
            if (this.isConnected && this.#cover.hasAttribute('data-shown')) this.#load();
        }
    }

    readonly #listen = (event: MessageEvent) => {
        if (event.source !== this.#frame.contentWindow) return;

        const message = event.data as DemoMessage | undefined;
        if (message?.type !== 'clowdy-demo:ready') return;

        this.chats = message.chats;
        this.#isReady = true;
        this.#frame.toggleAttribute('data-ready', true);
        this.#cover.removeAttribute('data-shown');
        clearTimeout(this.#waiting);
        // What changed while the frame was loading.
        this.#send({ type: 'clowdy-demo:theme', theme: this.getAttribute('theme') ?? 'system' });
        if (this.#wanted !== undefined) this.#send({ type: 'clowdy-demo:show', ...this.#wanted });
        this.#wanted = undefined;
        this.dispatchEvent(new Event('ready'));
    };

    #send(message: DemoMessage): void {
        if (this.#isReady) this.#frame.contentWindow?.postMessage(message, new URL(this.#address()).origin);
    }

    #address(): string {
        return new URL(this.getAttribute('src') ?? './app.html', import.meta.url).href;
    }

    #reset(): void {
        clearTimeout(this.#waiting);
        this.#cover.removeAttribute('aria-busy');
        this.#frame.removeAttribute('src');
    }

    #load(): void {
        this.#near.disconnect();
        // It was taken out of the page, or has begun.
        if (!this.isConnected || this.#frame.hasAttribute('src')) return;

        this.#cover.setAttribute('aria-busy', 'true');

        const address = new URL(this.#address());

        for (const name of ['theme', 'chat', 'lang']) {
            const value = this.getAttribute(name);

            if (value) address.searchParams.set(name, value);
        }

        this.#frame.src = address.href;
        this.#fit();
        if (this.#cover.hasAttribute('data-shown'))
            this.#waiting = setTimeout(() => {
                this.#reset();
                this.#fit();
            }, GIVE_UP_MS);
    }

    #fit(): void {
        const width = this.clientWidth;
        if (width === 0) return;

        this.#width = width;

        const isCompact = width < COMPACT_BELOW;
        const frameWidth = isCompact
            ? width
            : Math.max(width, Math.min(WINDOW.width, Math.max(WINDOW.smallest, Math.round(width * LARGEST_SHRINK))));
        // A phone's page has to stay in reach around the frame, or there is nothing to scroll it by.
        const frameHeight = isCompact
            ? Math.min(COMPACT_HEIGHT, Math.round(window.innerHeight * 0.86))
            : Math.max(WINDOW.lowest, Math.round((frameWidth * WINDOW.height) / WINDOW.width));
        const scale = width / frameWidth;

        const isWaiting = this.#cover.hasAttribute('data-shown') && !this.#frame.hasAttribute('src');

        this.style.height = `${isWaiting ? COVER_HEIGHT : Math.round(frameHeight * scale)}px`;
        Object.assign(this.#frame.style, {
            width: `${frameWidth}px`,
            height: `${frameHeight}px`,
            transform: scale === 1 ? 'none' : `scale(${scale})`,
        });
    }
}

if (!customElements.get('clowdy-demo')) customElements.define('clowdy-demo', ClowdyDemo);
