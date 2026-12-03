// @vitest-environment happy-dom
import { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';

import { Dialog } from './Dialog';
import Modal from './Modal';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

interface Handle {
    set: (open: boolean) => void;
    states: boolean[];
}

/** A controlled dialog, the way a card that shows the progress of an operation holds it: the parent's flag is the truth and `onOpenChange` writes it. */
function Host({ handle, name }: { handle: Handle; name?: string }) {
    const [open, setOpen] = useState(false);

    handle.set = setOpen;

    return (
        <Dialog
            name={name}
            isOpen={open}
            onOpenChange={next => {
                handle.states.push(next);
                setOpen(next);
            }}
        >
            <p>Content</p>
        </Dialog>
    );
}

let unmount: (() => void) | undefined;

function mount(name?: string) {
    const handle: Handle = { set: () => undefined, states: [] };
    const container = document.createElement('div');

    document.body.append(container);

    const root = createRoot(container);

    act(() => root.render(<Host handle={handle} name={name} />));
    unmount = () => act(() => root.unmount());

    return handle;
}

afterEach(async () => {
    unmount?.();
    unmount = undefined;

    for (const modal of Modal.opened) await modal.close(false);

    document.body.innerHTML = '';
});

describe('a Dialog closed while it is still opening', () => {
    // The modal draws on the next frame and finishes opening 200 ms later; a daemon's answer lands anywhere in that time.
    for (const delay of [0, 30, 120, 220, 320]) {
        it(`stays closed when the parent closes it ${delay} ms after opening it`, async () => {
            const handle = mount();

            // No `await` between the two presses at 0 ms: the frame the modal draws on cannot run in between.
            act(() => handle.set(true));
            if (delay > 0) await act(async () => sleep(delay));
            act(() => handle.set(false));
            await act(async () => sleep(900));

            expect(handle.states.at(-1)).not.toBe(true);
            expect(Modal.opened).toHaveLength(0);
        });
    }

    it('opens again after it was closed during its opening', async () => {
        const handle = mount('again');

        act(() => handle.set(true));
        act(() => handle.set(false));
        await act(async () => sleep(500));
        await act(async () => handle.set(true));
        await act(async () => sleep(500));

        expect(Modal.opened).toHaveLength(1);
        expect(document.body.textContent).toContain('Content');
    });

    it('opens the new modal when the parent asks for it again while the old one is going away', async () => {
        const handle = mount('quick');

        await act(async () => handle.set(true));
        await act(async () => sleep(400));
        expect(document.body.textContent).toContain('Content');

        // The closing animation lasts 150 ms; the second press lands in the middle of it.
        await act(async () => handle.set(false));
        await act(async () => sleep(50));
        await act(async () => handle.set(true));
        await act(async () => sleep(700));

        expect(Modal.opened.filter(modal => !modal.isClosing)).toHaveLength(1);
        expect(document.body.textContent).toContain('Content');
        // The parent asked for the close itself, so it is not told about it a second time, and so is not told it closed when it already asked to open.
        expect(handle.states).not.toContain(false);
    });

    it('still tells the parent when the person closes it', async () => {
        const handle = mount('person');

        await act(async () => handle.set(true));
        await act(async () => sleep(400));
        await act(async () => Modal.opened[0]?.cancel());
        await act(async () => sleep(500));

        expect(handle.states.at(-1)).toBe(false);
        expect(Modal.opened).toHaveLength(0);
    });
});

describe('a Modal closed before it opened', () => {
    function create() {
        const events: string[] = [];
        const modal = Modal.create({
            component: <p>Content</p>,
            animate: true,
            type: 'overlay',
            onOpen: () => events.push('open'),
            onClose: () => events.push('close'),
        });

        return { modal, events };
    }

    it('never opens afterwards and closes once', async () => {
        const { modal, events } = create();

        await act(async () => {
            await modal.close(false);
            await modal.close(false);
        });
        await act(async () => sleep(500));

        expect(events).toEqual(['close']);
        expect(Modal.opened).toHaveLength(0);
    });

    it('is not taken for the modal to reuse by the next one of the same name', async () => {
        const first = Modal.create({ name: 'same', component: <p>One</p>, animate: true, type: 'overlay' });

        await act(async () => sleep(50));

        const closing = first.close(false);
        const second = Modal.create({ name: 'same', component: <p>Two</p>, animate: true, type: 'overlay' });

        await act(async () => closing);

        expect(second).not.toBe(first);
        expect(Modal.opened).toContain(second);
    });

    it('is not anchored to the window of the one that is closing, which would take it along when its window goes', async () => {
        const first = Modal.create({ name: 'same', component: <p>One</p>, animate: true, type: 'window' });

        await act(async () => sleep(50));

        const closing = first.close(false);
        const second = Modal.create({ name: 'same', component: <p>Two</p>, animate: true, type: 'window' });

        expect(Modal.visible).not.toContain(first);
        expect(second.options.fromModal).toBeFalsy();

        await act(async () => closing);
        await act(async () => sleep(500));

        expect(Modal.opened).toEqual([second]);
        expect(second.isClosing).toBe(false);
    });

    it('closes instead of sticking when its anchor is gone as it opens', async () => {
        const events: string[] = [];
        const anchor = document.createElement('div');

        // Not in the document, so the window finds its anchor lost the moment it lays itself out. That closes it from inside `open`, which must not then start the opening animation: it would replace the closing one, and the window would stay for ever, half closed.
        Modal.create({
            component: <p>Content</p>,
            animate: true,
            type: 'window',
            target: anchor,
            onOpen: () => events.push('open'),
            onClose: () => events.push('close'),
        });

        await act(async () => sleep(700));

        expect(events).toEqual(['close']);
        expect(Modal.opened).toHaveLength(0);
        expect(document.querySelectorAll('[data-modal-root-container]')).toHaveLength(0);
    });
});
