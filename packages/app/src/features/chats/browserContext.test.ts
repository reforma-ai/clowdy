// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it } from 'vitest';

import { createFixtureData, FIXTURE_PROJECT_ID } from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { RootStore } from '../../stores';
import { visibleBrowserContext } from './browserContext';

let root: RootStore;
beforeEach(async () => {
    root = new RootStore(new FixtureTransport({ data: createFixtureData() }));
    await root.load();
    root.selectProject(FIXTURE_PROJECT_ID);
    root.ui.setWindowFitsHalf(true);
});
afterEach(() => {
    root.dispose();
    localStorage.clear();
});

const ui = () => root.ui.forProject(FIXTURE_PROJECT_ID);

it('gives the page the Browser tab shows beside the composer', () => {
    ui().setBrowserPage({ url: 'https://example.com/pricing?plan=pro', title: 'Pricing' });
    ui().openSidePanelTab('browser');

    expect(visibleBrowserContext(ui())).toEqual({ url: 'https://example.com/pricing?plan=pro', title: 'Pricing' });
});

it('gives nothing while another tab is shown, the panel is closed, or there is no page', () => {
    ui().setBrowserPage({ url: 'https://example.com/', title: 'Example' });

    ui().openSidePanelTab('files');
    expect(visibleBrowserContext(ui())).toBeUndefined();

    ui().openSidePanelTab('browser');
    expect(visibleBrowserContext(ui())).toBeDefined();

    ui().closeSidePanel();
    expect(visibleBrowserContext(ui())).toBeUndefined();

    ui().openSidePanelTab('browser');
    ui().setBrowserPage(null);
    expect(visibleBrowserContext(ui())).toBeUndefined();
});

it('cuts a long title and leaves out an address too long to carry whole', () => {
    ui().openSidePanelTab('browser');

    ui().setBrowserPage({ url: 'https://example.com/', title: 'x'.repeat(2000) });
    expect(visibleBrowserContext(ui())?.title).toHaveLength(512);

    ui().setBrowserPage({ url: `https://example.com/${'a'.repeat(9000)}`, title: 'Long' });
    expect(visibleBrowserContext(ui())).toBeUndefined();
});
