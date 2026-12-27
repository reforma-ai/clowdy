import { expect, test } from 'bun:test';

import { HostedPointer } from './hosted-pointer';

const sessionId = '11111111-1111-4111-8111-111111111111';
const crop = { x: 0, y: 0, width: 800, height: 600 };
function fixture() {
    let document = 0;
    const events: { method: string; params: Record<string, unknown>; cleanup: boolean }[] = [];
    const pointer = new HostedPointer({
        document: () => document,
        send: async (method, params) => {
            events.push({ method, params: params as Record<string, unknown>, cleanup: false });
        },
        cleanup: async (method, params) => {
            events.push({ method, params: params as Record<string, unknown>, cleanup: true });
        },
    });
    return {
        pointer,
        events,
        replace: () => document++,
        down: () =>
            pointer.input(
                { action: 'pointer', phase: 'down', sessionId, x: 0.1, y: 0.2, button: 'left' },
                crop,
                () => {}
            ),
    };
}
test('mouse release preserves target-over progression and CSS mapping', async () => {
    const f = fixture();
    await f.down();
    await f.pointer.input(
        { action: 'pointer', phase: 'up', sessionId, x: 0.5, y: 0.5, button: 'left' },
        crop,
        () => {}
    );
    expect(f.events.map(e => [e.params.type, e.params.x, e.params.y, e.params.buttons])).toEqual([
        ['mouseMoved', 80, 120, 0],
        ['mousePressed', 80, 120, 1],
        ['mouseMoved', 400, 300, 1],
        ['mouseMoved', 400, 300, 1],
        ['mouseReleased', 400, 300, 0],
    ]);
});
test('viewer cancellation releases last confirmed point without retiring page and permits new gesture', async () => {
    const f = fixture();
    await f.down();
    await f.pointer.input({ action: 'pointer', phase: 'move', sessionId, x: 0.4, y: 0.6 }, crop, () => {});
    await f.pointer.cancel();
    expect(f.events.slice(3)).toEqual([
        { method: 'Input.cancelDragging', params: {}, cleanup: true },
        {
            method: 'Input.dispatchMouseEvent',
            params: { type: 'mouseReleased', x: 320, y: 360, button: 'left', buttons: 0, clickCount: 0 },
            cleanup: true,
        },
    ]);
    await f.down();
    await f.pointer.cancel();
    expect(f.events.filter(e => e.params.type === 'mousePressed')).toHaveLength(2);
});
test('document replacement abandons held state without any stale release', async () => {
    const f = fixture();
    await f.down();
    f.replace();
    await f.pointer.cancel();
    expect(f.events).toHaveLength(2);
    await f.down();
    await f.pointer.cancel();
    expect(f.events.filter(e => e.params.type === 'mousePressed')).toHaveLength(2);
});

test('cancelled up cannot release or cancel a new gesture when an old move replies late', async () => {
    let finish!: () => void;
    let holdMove = false;
    const events: string[] = [];
    const pointer = new HostedPointer({
        document: () => 0,
        send: async (_method, params) => {
            const type = (params as { type: string }).type;
            events.push(type);
            if (type === 'mouseMoved' && holdMove) {
                holdMove = false;
                await new Promise<void>(resolve => {
                    finish = resolve;
                });
            }
        },
        cleanup: async method => {
            events.push(method);
        },
    });
    const down = () =>
        pointer.input({ action: 'pointer', phase: 'down', sessionId, x: 0.1, y: 0.2, button: 'left' }, crop, () => {});
    await down();
    holdMove = true;
    const old = pointer.input(
        { action: 'pointer', phase: 'up', sessionId, x: 0.5, y: 0.5, button: 'left' },
        crop,
        () => {}
    );
    await Promise.resolve();
    await pointer.cancel();
    await down();
    finish();
    await expect(old).rejects.toMatchObject({ code: 'conflict' });
    expect(events).toEqual([
        'mouseMoved',
        'mousePressed',
        'mouseMoved',
        'Input.cancelDragging',
        'Input.dispatchMouseEvent',
        'mouseMoved',
        'mousePressed',
    ]);
    await pointer.cancel();
});
