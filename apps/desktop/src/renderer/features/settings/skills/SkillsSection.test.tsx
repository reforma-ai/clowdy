// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { enrolledDaemonId } from '../../../../shared/daemons';
import { FIXTURE_EMPTY_PROJECT_ID, FIXTURE_PROJECT_ID } from '../../../daemon/fixtureData';
import { FixtureTransport } from '../../../daemon/fixtureTransport';
import { overrideTransport } from '../../../daemon/testing';
import { PlaceTransportProvider } from '../../../daemon/usePlaceTransport';
import { RootStore, RootStoreProvider } from '../../../stores';
import { SkillsSection } from './SkillsSection';

import type { SkillCatalog } from '@clowdy/protocol';
import type { Transport } from '../../../daemon/transport';

vi.mock('./RecommendedSkill', () => ({ RecommendedSkill: () => null }));
vi.mock('@clowdy/components/Select', async () => {
    const { createElement } = await import('react');
    return {
        Select: (props: any) =>
            createElement(
                'select',
                {
                    'aria-label': props['aria-label'],
                    value: props.selectedKey,
                    onChange: (event: any) => props.onSelectionChange(event.target.value),
                },
                props.items.map((item: any) => props.children(item))
            ),
    };
});
vi.mock('@clowdy/components/List', async () => {
    const { createElement } = await import('react');
    return { ListBoxItem: (props: any) => createElement('option', { value: props.id, key: props.id }, props.text) };
});
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let container: HTMLDivElement;
let reactRoot: Root;
let store: RootStore;
const flush = () =>
    act(async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
    });
const select = async (id: string) => {
    const element = container.querySelector('select')!;
    await act(async () => {
        element.value = id;
        element.dispatchEvent(new Event('change', { bubbles: true }));
    });
};
const deferred = <T,>() => {
    let resolve!: (value: T) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<T>((yes, no) => {
        resolve = yes;
        reject = no;
    });
    return { promise, resolve, reject };
};
async function open(overrides: Partial<Transport> = {}) {
    const base = new FixtureTransport();
    store = new RootStore(overrideTransport(base, overrides), { storage: { getItem: () => null, setItem: () => {} } });
    await store.load();
    await act(async () =>
        reactRoot.render(
            <RootStoreProvider value={store}>
                <SkillsSection />
            </RootStoreProvider>
        )
    );
}
beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    reactRoot = createRoot(container);
});
afterEach(() => {
    act(() => reactRoot.unmount());
    container.remove();
    store?.dispose();
});

it('shows the system skeleton while catalogs load', async () => {
    const waiting = deferred<SkillCatalog>();
    await open({ getSkills: () => waiting.promise });
    expect(container.querySelector('[aria-label="Loading system skills"]')).not.toBeNull();
    expect(container.querySelector('[aria-label="Enable system skills"]')).toBeNull();
});

it('switches global and project scopes with zero counts without changing the selected project', async () => {
    await open();
    await flush();
    const before = store.selectedProject?.project.id;
    const options = [...container.querySelectorAll('option')].map(option => option.textContent);
    expect(options[0]).toMatch(/^Global skills \(\d+\)$/);
    expect(options.some(option => option?.includes('(0)'))).toBe(true);
    await select(FIXTURE_PROJECT_ID);
    expect(container.textContent).toContain('booking-rules');
    expect(container.textContent).not.toContain('user:sql-review');
    expect(container.textContent).not.toContain('Claude and Codex');
    await select(FIXTURE_EMPTY_PROJECT_ID);
    expect(container.textContent).toContain('No skills found');
    await select('global');
    expect(container.textContent).toContain('user:sql-review');
    expect(store.selectedProject?.project.id).toBe(before);
});

it('does not show stale results after a reload and reports a project error independently', async () => {
    const base = new FixtureTransport();
    const old = deferred<SkillCatalog>();
    const fresh = deferred<SkillCatalog>();
    const retry = deferred<SkillCatalog>();
    let generation = 0;
    await open({
        getSkills: id => (id === FIXTURE_PROJECT_ID ? [old, fresh, retry][generation++]!.promise : base.getSkills(id)),
    });
    await select(FIXTURE_PROJECT_ID);
    await act(async () => {
        store.skillsRevision++;
    });
    await act(async () => {
        old.resolve(await base.getSkills(FIXTURE_PROJECT_ID));
    });
    expect(container.textContent).not.toContain('booking-rules');
    expect(container.querySelector('[aria-label="Loading skills"]')).not.toBeNull();
    await act(async () => {
        fresh.reject(new Error('offline'));
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('offline');
    expect(container.querySelector('[aria-label="Enable system skills"]')).not.toBeNull();
    expect(
        [...container.querySelectorAll('option')].find(option => option.value === FIXTURE_PROJECT_ID)?.textContent
    ).not.toMatch(/\(\d+\)/);

    const systemToggle = container.querySelector('[aria-label="Enable system skills"]');
    await act(async () => container.querySelector<HTMLButtonElement>('[role="alert"] button')!.click());
    expect(container.querySelector('[aria-label="Loading skills"]')).not.toBeNull();
    expect(container.querySelector('[aria-label="Enable system skills"]')).toBe(systemToggle);
    await act(async () => retry.resolve(await base.getSkills(FIXTURE_PROJECT_ID)));
    expect(container.textContent).toContain('booking-rules');
});

it('shows skill paths for multiple project folders and reloads after folders change', async () => {
    const base = new FixtureTransport();
    let requests = 0;
    await open({
        getSkills: async id => {
            const catalog = await base.getSkills(id);
            if (id === FIXTURE_PROJECT_ID) {
                requests++;
                const projectSkills = catalog.entries.filter(entry => entry.source === 'project');
                projectSkills[0]!.path = '/work/first/.agents/skills/booking-rules';
                projectSkills[1]!.path = '/work/second/.claude/skills/fleet-import';
            }
            return catalog;
        },
    });
    await select(FIXTURE_PROJECT_ID);
    expect(container.querySelector('[title="/work/first/.agents/skills/booking-rules"]')).not.toBeNull();
    expect(container.querySelector('[title="/work/second/.claude/skills/fleet-import"]')).not.toBeNull();
    await act(async () => {
        store.projects = store.projects.map(project =>
            project.id === FIXTURE_PROJECT_ID
                ? {
                      ...project,
                      folders: [
                          { id: 'first', path: '/work/first' },
                          { id: 'extra', path: '/work/second' },
                      ],
                  }
                : project
        );
    });
    expect(requests).toBe(2);
    expect(container.textContent).toContain('Folder: /work/first');
    expect(container.textContent).toContain('Folder: /work/second');
});

it('keeps remote skills mounted while refreshing after a toggle', async () => {
    const localBase = new FixtureTransport();
    const localGetSkills = vi.fn((projectId?: string) => localBase.getSkills(projectId));
    const localCommand = vi.fn((input: Parameters<Transport['command']>[0]) => localBase.command(input));
    const localTransport = overrideTransport(localBase, { getSkills: localGetSkills, command: localCommand });

    const remoteBase = new FixtureTransport();
    const refresh = deferred<void>();
    let delayRefresh = false;
    const remoteGetSkills = vi.fn(async (projectId?: string) => {
        if (delayRefresh) await refresh.promise;
        const catalog = await remoteBase.getSkills(projectId);
        return {
            ...catalog,
            entries: catalog.entries.map(entry =>
                entry.name === 'user:sql-review' ? { ...entry, name: 'user:remote-skill' } : entry
            ),
        };
    });
    const remoteCommand = vi.fn((input: Parameters<Transport['command']>[0]) => remoteBase.command(input));
    const remoteTransport = overrideTransport(remoteBase, { getSkills: remoteGetSkills, command: remoteCommand });

    store = new RootStore(localTransport, {
        storage: { getItem: () => null, setItem: () => {} },
        ensureWorkspace: async ({ connectionId, machineId }) => ({
            daemonId: enrolledDaemonId(connectionId, machineId),
            url: 'http://127.0.0.1:4555',
            token: 'tok',
            status: 'connected',
        }),
        createEnrolledTransport: () => remoteTransport,
    });
    await store.load();
    const peer = await store.openEnrolledDaemon({
        connectionId: 'conn_1',
        machineId: 'mach_1',
        backendId: 'bk_1',
    });
    localGetSkills.mockClear();
    localCommand.mockClear();

    await act(async () =>
        reactRoot.render(
            <RootStoreProvider value={store}>
                <PlaceTransportProvider value={peer.gatedTransport}>
                    <SkillsSection />
                </PlaceTransportProvider>
            </RootStoreProvider>
        )
    );
    await flush();

    expect(container.textContent).toContain('user:remote-skill');
    expect(remoteGetSkills).toHaveBeenCalled();
    expect(localGetSkills).not.toHaveBeenCalled();

    const systemToggle = () => container.querySelector<HTMLInputElement>('input[aria-label="Enable system skills"]');
    const toggle = systemToggle()!;
    expect(toggle.checked).toBe(true);
    delayRefresh = true;
    await act(async () => {
        toggle.focus();
        toggle.click();
    });
    await flush();

    expect(remoteCommand).toHaveBeenCalledWith({ type: 'skills.setEnabled', name: 'clowdy:*', enabled: false });
    expect(localCommand).not.toHaveBeenCalled();
    expect(systemToggle()).toBe(toggle);
    expect(document.activeElement).toBe(toggle);
    expect(container.textContent).toContain('user:remote-skill');
    expect(toggle.getAttribute('aria-readonly')).toBe('true');
    await act(async () => toggle.click());
    expect(remoteCommand).toHaveBeenCalledTimes(1);

    await act(async () => refresh.resolve());

    expect(systemToggle()).toBe(toggle);
    expect(toggle.checked).toBe(false);
    expect(toggle.getAttribute('aria-readonly')).not.toBe('true');
});
