import { BrowserSnapshot } from '@clowdy/lib/browserObservation';
import { expect, it } from 'vitest';

import recorded from '../../../scripts/fixtures/browser-observation/recorded.json';

function replay(entries: Array<{ method: string; result?: unknown }>) {
    let index = 0;
    return async (method: string) => {
        const entry = entries[index++];
        expect(entry?.method).toBe(method);
        if (!('result' in entry)) throw new Error('Frame is in another process');
        return entry.result;
    };
}

it('reads the recorded page, changes the menu, and invalidates refs after navigation', async () => {
    const snapshot = new BrowserSnapshot();
    const first = await snapshot.observe(replay(recorded.initialRecording), 'Fixture', 'http://127.0.0.1/');
    expect(first).toContain('1 button (collapsed) "Menu"');
    expect(first.match(/button "Frame action"/g)).toHaveLength(2);
    expect(first).not.toContain('not-for-output');
    const menu = await snapshot.observe(replay(recorded.menuRecording), 'Fixture', 'http://127.0.0.1/');
    expect(menu).toContain('~ 1 button (expanded) "Menu"');
    expect(menu).toContain('link "Pricing"');
    expect(menu.split('\n').length).toBeLessThanOrEqual(7);
    expect(snapshot.resolve(1)?.generation).toBe(0);
    snapshot.navigation();
    expect(snapshot.resolve(1)?.generation).not.toBe(snapshot.generation);
    const after = await snapshot.observe(replay(recorded.initialRecording), 'Fixture', 'http://127.0.0.1/');
    expect(after).not.toMatch(/(?:^|\n)1 button \(collapsed\)/);
});

it('requires a fresh observation before reusing a frame ref after debugger reattachment', async () => {
    const snapshot = new BrowserSnapshot();
    const first = await snapshot.observe(replay(recorded.initialRecording), 'Fixture', 'http://127.0.0.1/');
    const frameRefs = [...first.matchAll(/(\d+) button "Frame action"/g)].map(match => Number(match[1]));
    const frameRef = frameRefs.find(ref => snapshot.resolve(ref)?.session)!;
    const before = snapshot.resolve(frameRef)!;
    expect(before.session).toBeTruthy();
    expect(snapshot.describe(before.backendNodeId, before.session)).toBe(`${frameRef} button "Frame action"`);
    snapshot.detached();
    expect(snapshot.resolve(frameRef)?.generation).not.toBe(snapshot.generation);
    expect(snapshot.describe(before.backendNodeId, before.session)).toBeUndefined();

    const reattached = structuredClone(recorded.initialRecording);
    const attach = reattached.find(entry => entry.method === 'Target.attachToTarget');
    if (!attach || !('result' in attach)) throw new Error('Missing recorded frame session');
    (attach.result as { sessionId: string }).sessionId = 'new-session';
    await snapshot.observe(replay(reattached), 'Fixture', 'http://127.0.0.1/');
    expect(snapshot.resolve(frameRef)).toEqual({
        generation: snapshot.generation,
        backendNodeId: before.backendNodeId,
        session: 'new-session',
    });
    expect(snapshot.describe(before.backendNodeId, 'new-session')).toBe(`${frameRef} button "Frame action"`);
});

it('rejects an observation interrupted by debugger detachment', async () => {
    const snapshot = new BrowserSnapshot();
    let release!: (value: unknown) => void;
    const pending = new Promise(resolve => {
        release = resolve;
    });
    const send = async (method: string) => {
        if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { clientWidth: 1000, clientHeight: 800 } };
        if (method === 'Runtime.evaluate') return { result: { value: { dpr: 1 } } };
        if (method === 'DOMSnapshot.captureSnapshot') return { documents: [], strings: [] };
        return pending;
    };
    const read = snapshot.observe(send, '', 'https://example.com', 'full');
    await Promise.resolve();
    await Promise.resolve();
    snapshot.detached();
    release({ nodes: [{ nodeId: '1', backendDOMNodeId: 1, role: { value: 'button' }, name: { value: 'Old' } }] });
    await expect(read).rejects.toThrow('Page changed while reading');
    expect(snapshot.resolve(1)).toBeUndefined();
});

it('finds controls and reports no changes for an unchanged observation', async () => {
    const snapshot = new BrowserSnapshot();
    await snapshot.observe(replay(recorded.initialRecording), 'Fixture', 'http://127.0.0.1/');
    await snapshot.observe(replay(recorded.menuRecording), 'Fixture', 'http://127.0.0.1/');
    const unchanged = await snapshot.observe(replay(recorded.menuRecording), 'Fixture', 'http://127.0.0.1/');
    expect(unchanged).toContain('No changes');
    expect(snapshot.find({ role: 'link', name: 'Pricing' })).toContain('link "Pricing"');
});

it('lists controls in interactive mode without folding the links', async () => {
    const snapshot = new BrowserSnapshot();
    await snapshot.observe(replay(recorded.initialRecording), 'Fixture', 'http://127.0.0.1/', 'interactive');
    const menu = await snapshot.observe(replay(recorded.menuRecording), 'Fixture', 'http://127.0.0.1/', 'interactive');
    expect(menu).toContain('link "Pricing"');
    expect(menu).not.toContain(' navigation');
});

it('reports reordered controls and anchors an insertion at the start', async () => {
    const snapshot = new BrowserSnapshot();
    let order = ['2', '3'];
    const send = async (method: string) => {
        if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { clientWidth: 1000, clientHeight: 800 } };
        if (method === 'Runtime.evaluate') return { result: { value: { dpr: 1 } } };
        if (method === 'DOMSnapshot.captureSnapshot') return { documents: [], strings: [] };
        return {
            nodes: [
                { nodeId: '1', role: { value: 'RootWebArea' }, childIds: order },
                ...['2', '3', '4'].map(id => ({
                    nodeId: id,
                    backendDOMNodeId: Number(id),
                    role: { value: 'button' },
                    name: { value: id },
                })),
            ].filter(node => node.nodeId === '1' || order.includes(node.nodeId)),
        };
    };
    await snapshot.observe(send, '', 'https://example.com', 'full');
    order = ['4', '3', '2'];
    const diff = await snapshot.observe(send, '', 'https://example.com', 'full');
    expect(diff).toContain('button "4" (at start)');
    expect(diff).toContain('~ 2 button "3"');
    expect(diff).not.toContain('No changes');
});

it('does not issue old document refs when navigation interrupts a read', async () => {
    const snapshot = new BrowserSnapshot();
    let release!: (value: unknown) => void;
    const pending = new Promise(resolve => {
        release = resolve;
    });
    const send = async (method: string) => {
        if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { clientWidth: 1000, clientHeight: 800 } };
        if (method === 'Runtime.evaluate') return { result: { value: { dpr: 1 } } };
        if (method === 'DOMSnapshot.captureSnapshot') return { documents: [], strings: [] };
        return pending;
    };
    const read = snapshot.observe(send, '', 'https://example.com', 'full');
    await Promise.resolve();
    await Promise.resolve();
    snapshot.navigation();
    release({ nodes: [{ nodeId: '1', backendDOMNodeId: 1, role: { value: 'button' }, name: { value: 'Old' } }] });
    await expect(read).rejects.toThrow('Page changed while reading');
    expect(snapshot.resolve(1)).toBeUndefined();
});

it('limits large results without using the truncated result as the diff baseline', async () => {
    const snapshot = new BrowserSnapshot();
    const send = async (method: string) => {
        if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { clientWidth: 1000, clientHeight: 800 } };
        if (method === 'Runtime.evaluate') return { result: { value: { dpr: 1 } } };
        if (method === 'DOMSnapshot.captureSnapshot') return { documents: [], strings: [] };
        return {
            nodes: [
                { nodeId: '1', backendDOMNodeId: 1, role: { value: 'button' }, name: { value: 'x'.repeat(120000) } },
            ],
        };
    };
    const first = await snapshot.observe(send, '', 'https://example.com', 'full');
    const second = await snapshot.observe(send, '', 'https://example.com', 'full');
    expect(first.length).toBeLessThanOrEqual(100000);
    expect(first).toContain('Observation truncated');
    expect(second).not.toContain('No changes');
    const found = snapshot.find({ role: 'button' });
    expect(found.length).toBeLessThanOrEqual(100000);
    expect(found).toContain('Find results truncated');
});

it('preserves clickable controls and link destinations in paragraphs', async () => {
    const snapshot = new BrowserSnapshot();
    const send = async (method: string) => {
        if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { clientWidth: 1000, clientHeight: 800 } };
        if (method === 'Runtime.evaluate') return { result: { value: { dpr: 1 } } };
        if (method === 'DOMSnapshot.captureSnapshot')
            return {
                strings: [],
                documents: [{ nodes: { backendNodeId: [1, 2, 3, 4], isClickable: { index: [1] } }, layout: {} }],
            };
        return {
            nodes: [
                { nodeId: '1', backendDOMNodeId: 1, role: { value: 'paragraph' }, childIds: ['2', '3', '4'] },
                { nodeId: '2', backendDOMNodeId: 2, role: { value: 'generic' }, name: { value: 'Open' } },
                {
                    nodeId: '3',
                    backendDOMNodeId: 3,
                    role: { value: 'link' },
                    name: { value: 'Details' },
                    properties: [{ name: 'url', value: { value: 'https://example.com/details' } }],
                },
                {
                    nodeId: '4',
                    backendDOMNodeId: 4,
                    role: { value: 'link' },
                    name: { value: 'External' },
                    properties: [{ name: 'url', value: { value: 'https://www.other.test/path?q=1' } }],
                },
            ],
        };
    };
    const result = await snapshot.observe(send, '', 'https://example.com', 'full');
    expect(result).toContain('clickable "Open"');
    expect(result).toContain('link "Details" Value: /details');
    expect(result).toContain('link "External" Value: https://www.other.test/path?q=1');
});

it.each([
    ['same-origin encoding', 'https://example.com/', 'https://example.com/a%20b?q=one%20two', '/a%20b?q=one%20two'],
    ['HTTP origin', 'https://example.com/', 'http://other.test/path', 'http://other.test/path'],
    ['HTTPS origin', 'https://example.com/', 'https://other.test/path', 'https://other.test/path'],
    ['www origin', 'https://example.com/', 'https://www.other.test/path', 'https://www.other.test/path'],
    ['mailto on a file page', 'file:///tmp/page.html', 'mailto:hello@example.test', 'mailto:hello@example.test'],
    ['file on a file page', 'file:///tmp/page.html', 'file:///tmp/other.html', 'file:///tmp/other.html'],
    [
        'credentials',
        'https://example.com/',
        'https://test-user:test-password@example.com/path',
        '"https://example.com/path [credentials redacted]"',
    ],
    ['javascript whitespace', 'https://example.com/', 'javascript:void 0', '"javascript:void 0"'],
])('preserves or safely redacts %s in observed and found links', async (_label, page, destination, expected) => {
    const snapshot = new BrowserSnapshot();
    const send = async (method: string) => {
        if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { clientWidth: 1000, clientHeight: 800 } };
        if (method === 'Runtime.evaluate') return { result: { value: { dpr: 1 } } };
        if (method === 'DOMSnapshot.captureSnapshot') return { documents: [], strings: [] };
        return {
            nodes: [
                {
                    nodeId: '1',
                    backendDOMNodeId: 1,
                    role: { value: 'link' },
                    name: { value: 'Destination' },
                    properties: [{ name: 'url', value: { value: destination } }],
                },
            ],
        };
    };
    const observed = await snapshot.observe(send, '', page, 'full');
    expect(observed).toContain(`Value: ${expected}`);
    expect(snapshot.find({ role: 'link', name: 'Destination' })).toContain(`Value: ${expected}`);
    expect(observed).not.toContain('test-password');
});

it('withholds folded destinations without visible geometry and includes visible destination changes in diffs', async () => {
    const snapshot = new BrowserSnapshot();
    let destination = 'https://visible.test/one';
    const send = async (method: string) => {
        if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { clientWidth: 500, clientHeight: 100 } };
        if (method === 'Runtime.evaluate') return { result: { value: { dpr: 1 } } };
        if (method === 'DOMSnapshot.captureSnapshot')
            return {
                strings: [],
                documents: [
                    {
                        nodes: { backendNodeId: [1, 3, 4] },
                        layout: {
                            nodeIndex: [0, 1, 2],
                            bounds: [
                                [0, 0, 100, 200],
                                [0, 150, 40, 20],
                                [0, 10, 40, 20],
                            ],
                        },
                    },
                ],
            };
        return {
            nodes: [
                { nodeId: '1', backendDOMNodeId: 1, role: { value: 'paragraph' }, childIds: ['2', '3', '4'] },
                {
                    nodeId: '2',
                    backendDOMNodeId: 2,
                    role: { value: 'link' },
                    name: { value: 'Unknown' },
                    properties: [{ name: 'url', value: { value: 'https://unknown.test/' } }],
                },
                {
                    nodeId: '3',
                    backendDOMNodeId: 3,
                    role: { value: 'link' },
                    name: { value: 'Clipped' },
                    properties: [{ name: 'url', value: { value: 'https://clipped.test/' } }],
                },
                {
                    nodeId: '4',
                    backendDOMNodeId: 4,
                    role: { value: 'link' },
                    name: { value: 'Visible' },
                    properties: [{ name: 'url', value: { value: destination } }],
                },
            ],
        };
    };
    const first = await snapshot.observe(send, '', 'https://example.com/');
    expect(first).toContain('[1 Unknown]');
    expect(first).not.toContain('https://unknown.test/');
    expect(first).not.toContain('https://clipped.test/');
    expect(first).toContain('[3 Visible](https://visible.test/one)');
    destination = 'https://visible.test/two';
    const diff = await snapshot.observe(send, '', 'https://example.com/');
    expect(diff).toContain('[3 Visible](https://visible.test/two)');
    expect(diff).not.toContain('https://unknown.test/');
    const full = await snapshot.observe(send, '', 'https://example.com/', 'full', true);
    expect(full).toContain('[1 Unknown](https://unknown.test/)');
    expect(full).toContain('[2 Clipped](https://clipped.test/)');
});

it('omits collapsed options without layout from the viewport', async () => {
    const snapshot = new BrowserSnapshot();
    const send = async (method: string) => {
        if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { clientWidth: 1000, clientHeight: 800 } };
        if (method === 'Runtime.evaluate') return { result: { value: { dpr: 1 } } };
        if (method === 'DOMSnapshot.captureSnapshot')
            return {
                strings: [],
                documents: [
                    { nodes: { backendNodeId: [1, 2] }, layout: { nodeIndex: [0], bounds: [[0, 0, 100, 20]] } },
                ],
            };
        return {
            nodes: [
                {
                    nodeId: '1',
                    backendDOMNodeId: 1,
                    role: { value: 'combobox' },
                    name: { value: 'Language' },
                    childIds: ['2'],
                    properties: [{ name: 'expanded', value: { value: false } }],
                },
                { nodeId: '2', backendDOMNodeId: 2, role: { value: 'option' }, name: { value: 'Hidden language' } },
            ],
        };
    };
    const text = await snapshot.observe(send, '', 'https://example.com');
    expect(text).toContain('combobox (collapsed) "Language"');
    expect(text).not.toContain('Hidden language');
});

it('folds links within superscript and code and keeps their destinations searchable', async () => {
    const snapshot = new BrowserSnapshot();
    const send = async (method: string) => {
        if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { clientWidth: 1000, clientHeight: 800 } };
        if (method === 'Runtime.evaluate') return { result: { value: { dpr: 1 } } };
        if (method === 'DOMSnapshot.captureSnapshot') return { strings: [], documents: [] };
        return {
            nodes: [
                { nodeId: '1', backendDOMNodeId: 1, role: { value: 'paragraph' }, childIds: ['2', '3'] },
                { nodeId: '2', backendDOMNodeId: 2, role: { value: 'superscript' }, childIds: ['4'] },
                { nodeId: '3', backendDOMNodeId: 3, role: { value: 'code' }, childIds: ['5'] },
                {
                    nodeId: '4',
                    backendDOMNodeId: 4,
                    role: { value: 'link' },
                    name: { value: 'Citation' },
                    properties: [{ name: 'url', value: { value: 'https://www.other.test/ref' } }],
                },
                { nodeId: '5', backendDOMNodeId: 5, role: { value: 'StaticText' }, name: { value: 'example()' } },
            ],
        };
    };
    const result = await snapshot.observe(send, '', 'https://example.com', 'full');
    expect(result).toContain('[1 Citation](https://www.other.test/ref)example()');
    expect(snapshot.find({ role: 'link', name: 'Citation' })).toContain('Value: https://www.other.test/ref');
});

it.each([
    ['same origin', 'https://example.com/local?q=1', '/local?q=1'],
    ['HTTP', 'http://www.other.test/path', 'http://www.other.test/path'],
    ['HTTPS', 'https://other.test/path', 'https://other.test/path'],
    ['credentials', 'https://user:password@www.other.test/path', 'https://www.other.test/path [credentials redacted]'],
])('keeps the %s destination on folded links', async (_label, destination, expected) => {
    const snapshot = new BrowserSnapshot();
    const send = async (method: string) => {
        if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { clientWidth: 1000, clientHeight: 800 } };
        if (method === 'Runtime.evaluate') return { result: { value: { dpr: 1 } } };
        if (method === 'DOMSnapshot.captureSnapshot') return { strings: [], documents: [] };
        return {
            nodes: [
                { nodeId: '1', backendDOMNodeId: 1, role: { value: 'paragraph' }, childIds: ['2'] },
                {
                    nodeId: '2',
                    backendDOMNodeId: 2,
                    role: { value: 'link' },
                    name: { value: 'Read' },
                    properties: [{ name: 'url', value: { value: destination } }],
                },
            ],
        };
    };
    const text = await snapshot.observe(send, '', 'https://example.com/', 'full');
    expect(text).toContain(`[1 Read](${expected})`);
    expect(snapshot.find({ role: 'link', name: 'Read' })).toContain('1 link');
    expect(text).not.toContain('user:password');
});

it('clips child frame controls to the frame viewport', async () => {
    const snapshot = new BrowserSnapshot();
    const send = async (method: string, params?: any) => {
        if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { clientWidth: 1000, clientHeight: 800 } };
        if (method === 'Runtime.evaluate') return { result: { value: { dpr: 1 } } };
        if (method === 'DOMSnapshot.captureSnapshot')
            return {
                strings: [],
                documents: [
                    {
                        nodes: { backendNodeId: [1, 2, 3] },
                        layout: {
                            nodeIndex: [0, 1, 2],
                            bounds: [
                                [50, 100, 300, 100],
                                [10, 10, 50, 20],
                                [10, 150, 50, 20],
                            ],
                        },
                    },
                ],
            };
        if (method === 'DOM.describeNode') return { node: { frameId: 'frame' } };
        if (params?.frameId)
            return {
                nodes: [
                    { nodeId: '2', backendDOMNodeId: 2, role: { value: 'button' }, name: { value: 'Visible' } },
                    { nodeId: '3', backendDOMNodeId: 3, role: { value: 'button' }, name: { value: 'Clipped' } },
                ],
            };
        return { nodes: [{ nodeId: '1', backendDOMNodeId: 1, role: { value: 'Iframe' } }] };
    };
    const text = await snapshot.observe(send, '', 'https://example.com');
    expect(text).toContain('button "Visible"');
    expect(text).not.toContain('button "Clipped"');
});

it('shows only visible text box ranges in the viewport while full mode retains the paragraph', async () => {
    const snapshot = new BrowserSnapshot();
    const send = async (method: string) => {
        if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { clientWidth: 500, clientHeight: 100 } };
        if (method === 'Runtime.evaluate') return { result: { value: { dpr: 1 } } };
        if (method === 'DOMSnapshot.captureSnapshot')
            return {
                strings: ['Visible hidden'],
                documents: [
                    {
                        nodes: { backendNodeId: [1, 2] },
                        layout: {
                            nodeIndex: [0, 1],
                            bounds: [
                                [0, 0, 100, 200],
                                [0, 0, 100, 200],
                            ],
                            text: [-1, 0],
                        },
                        textBoxes: {
                            layoutIndex: [1, 1],
                            start: [0, 8],
                            length: [7, 6],
                            bounds: [
                                [0, 10, 50, 20],
                                [0, 150, 50, 20],
                            ],
                        },
                    },
                ],
            };
        return {
            nodes: [
                { nodeId: '1', backendDOMNodeId: 1, role: { value: 'paragraph' }, childIds: ['2'] },
                { nodeId: '2', backendDOMNodeId: 2, role: { value: 'StaticText' }, name: { value: 'Visible hidden' } },
            ],
        };
    };
    const visible = await snapshot.observe(send, '', 'https://example.com');
    const full = await snapshot.observe(send, '', 'https://example.com', 'full', true);
    expect(visible).toContain('text "Visible"');
    expect(visible).not.toContain('hidden');
    expect(full).toContain('text "Visible hidden"');
});

it('accounts for a scrolled child frame when clipping controls', async () => {
    const snapshot = new BrowserSnapshot();
    const send = async (method: string, params?: any) => {
        if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { clientWidth: 500, clientHeight: 500 } };
        if (method === 'Runtime.evaluate') return { result: { value: { dpr: 2 } } };
        if (method === 'DOMSnapshot.captureSnapshot')
            return {
                strings: ['child'],
                documents: [
                    { nodes: { backendNodeId: [1] }, layout: { nodeIndex: [0], bounds: [[0, 0, 400, 200]] } },
                    {
                        frameId: 0,
                        scrollOffsetY: 200,
                        nodes: { backendNodeId: [2] },
                        layout: { nodeIndex: [0], bounds: [[0, 240, 100, 40]] },
                    },
                ],
            };
        if (method === 'DOM.describeNode') return { node: { frameId: 'child' } };
        return params?.frameId
            ? { nodes: [{ nodeId: '2', backendDOMNodeId: 2, role: { value: 'button' }, name: { value: 'Scrolled' } }] }
            : { nodes: [{ nodeId: '1', backendDOMNodeId: 1, role: { value: 'Iframe' } }] };
    };
    const text = await snapshot.observe(send, '', 'https://example.com');
    expect(text).toContain('button "Scrolled"');
});

it('flattens unnamed landmarks while preserving named landmarks and their controls', async () => {
    const snapshot = new BrowserSnapshot();
    const send = async (method: string) => {
        if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { clientWidth: 500, clientHeight: 500 } };
        if (method === 'Runtime.evaluate') return { result: { value: { dpr: 1 } } };
        if (method === 'DOMSnapshot.captureSnapshot') return { strings: [], documents: [] };
        return {
            nodes: [
                { nodeId: '1', backendDOMNodeId: 1, role: { value: 'main' }, childIds: ['2', '3'] },
                { nodeId: '2', backendDOMNodeId: 2, role: { value: 'button' }, name: { value: 'Save' } },
                {
                    nodeId: '3',
                    backendDOMNodeId: 3,
                    role: { value: 'navigation' },
                    name: { value: 'Tools' },
                    childIds: ['4'],
                },
                { nodeId: '4', backendDOMNodeId: 4, role: { value: 'link' }, name: { value: 'Settings' } },
            ],
        };
    };
    const text = await snapshot.observe(send, '', 'https://example.com', 'full');
    expect(text).not.toMatch(/\d+ main/);
    expect(text).toContain('button "Save"');
    expect(text).toContain('navigation "Tools"');
    expect(text).toContain('link "Settings"');
});

it('omits only image descriptions already present as words in an interactive ancestor', async () => {
    const snapshot = new BrowserSnapshot();
    const send = async (method: string) => {
        if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { clientWidth: 500, clientHeight: 500 } };
        if (method === 'Runtime.evaluate') return { result: { value: { dpr: 1 } } };
        if (method === 'DOMSnapshot.captureSnapshot') return { strings: [], documents: [] };
        return {
            nodes: [
                {
                    nodeId: '1',
                    backendDOMNodeId: 1,
                    role: { value: 'link' },
                    name: { value: 'Wikipedia The Free Encyclopedia' },
                    childIds: ['2', '3', '4', '5'],
                },
                { nodeId: '2', backendDOMNodeId: 2, role: { value: 'image' }, name: { value: 'Wikipedia' } },
                {
                    nodeId: '3',
                    backendDOMNodeId: 3,
                    role: { value: 'image' },
                    name: { value: 'The Free Encyclopedia' },
                },
                { nodeId: '4', backendDOMNodeId: 4, role: { value: 'image' }, name: { value: 'Globe logo' } },
                { nodeId: '5', backendDOMNodeId: 5, role: { value: 'image' }, name: { value: 'Wiki' } },
            ],
        };
    };
    const text = await snapshot.observe(send, '', 'https://example.com', 'full');
    expect(text).toContain('link "Wikipedia The Free Encyclopedia"');
    expect(text).not.toContain('image "Wikipedia"');
    expect(text).not.toContain('image "The Free Encyclopedia"');
    expect(text).toContain('image "Globe logo"');
    expect(text).toContain('image "Wiki"');
});
