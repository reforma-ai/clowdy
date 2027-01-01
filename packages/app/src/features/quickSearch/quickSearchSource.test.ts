// @vitest-environment happy-dom
import { MemoryFileSystem } from '@clowdy/file-manager/memory';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    createFixtureData,
    FIXTURE_PROJECT_ID,
    FIXTURE_WORKSPACE_CHAT_ID,
    withFixtureWorkspace,
} from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { RootStore as Root } from '../../stores';
import { filesStoreOf } from '../files/useFilesStore';
import { chatPlace } from '../sidePanel/currentPlace';
import { mergeFiles, quickSearchSource } from './quickSearchSource';

import type { ChatWorkspace, ProjectFolder, ProjectId } from '@clowdy/protocol';
import type { ProjectState, RootStore } from '../../stores';

describe('the files of two lists as one', () => {
    it('puts the names that start with the word first, then the ones that have it, then the paths, the shorter first, each file once', () => {
        expect(
            mergeFiles(
                'price',
                ['docs/price-list.md', 'src/booking/price.ts'],
                ['src/booking/price.ts', 'price.config.ts', 'src/price/index.ts', 'src/booking/old-price.ts']
            )
        ).toEqual([
            'price.config.ts',
            'docs/price-list.md',
            'src/booking/price.ts',
            'src/booking/old-price.ts',
            'src/price/index.ts',
        ]);
    });

    it('puts a hidden file after the others that name the words as well, while keeping visible doc dot-folders equal to regular files', () => {
        expect(mergeFiles('plan', ['.github/plan.md', 'docs/plan.md'])).toEqual(['docs/plan.md', '.github/plan.md']);
        expect(mergeFiles('plan', ['.briefback/plan.md', 'docs/plan.md'])).toEqual([
            'docs/plan.md',
            '.briefback/plan.md',
        ]);
        expect(mergeFiles('plan', ['src/.cache/plan.ts', 'a/b/c/plan.ts', 'plan-notes-long.md'])).toEqual([
            'a/b/c/plan.ts',
            'plan-notes-long.md',
            'src/.cache/plan.ts',
        ]);
    });

    it('keeps the first list ahead of the second where they tie', () => {
        expect(mergeFiles('a b', ['aa.ts'], ['ab.ts'])).toEqual(['aa.ts', 'ab.ts']);
        expect(mergeFiles('', ['b.ts'], ['a.ts'])).toEqual(['b.ts', 'a.ts']);
    });
});

describe('the names the palette looks for', () => {
    const FOLDER = { id: 'f1' } as ProjectFolder;
    const OTHER = 'f2';

    /** A folder whose project list says `listed` and whose tree has `files`; a folder that cannot be listed with `files` left out. */
    function source({
        listed,
        files,
    }: {
        listed: (projectId: string, query: string) => Promise<Array<{ folderId: string; path: string }>>;
        files?: Record<string, string>;
    }) {
        const fileSystem = vi.fn(() => {
            if (!files) throw new Error('unreachable');

            return new MemoryFileSystem(files);
        });
        const root = {
            transport: { getProjectFiles: vi.fn(listed), fileSystem },
            transportFor(this: { transport: import('../../daemon/transport').Transport }) {
                return this.transport;
            },
            projects: [],
        } as unknown as RootStore;

        const project = {
            id: 'p1' as ProjectId,
            chats: new Map(),
            runs: new Map(),
            project: { folders: [FOLDER] },
        } as unknown as ProjectState;

        return quickSearchSource(root, project, { folder: FOLDER }).files;
    }

    it("are the project's files of this folder and the ones in the folder's tree, such as a file that git ignores", async () => {
        const files = source({
            listed: async () => [
                { folderId: FOLDER.id, path: 'src/backlog.ts' },
                { folderId: OTHER, path: 'other/backlog.md' },
            ],
            files: { 'BACKLOG.md': '', 'src/backlog.ts': '', 'src/other.ts': '' },
        });

        expect(await files('backlog')).toEqual(['BACKLOG.md', 'src/backlog.ts']);
        expect((await files('BACKLOG.md'))[0]).toBe('BACKLOG.md');
    });

    it("need every word, as the project's list does", async () => {
        const files = source({
            listed: async () => [],
            files: { 'src/booking/price.ts': '', 'src/booking/index.ts': '', 'src/price.ts': '' },
        });

        expect(await files('booking price')).toEqual(['src/booking/price.ts']);
    });

    it('leave out the hidden files that only the tree knows, since it does not show them: git ignores those, such as caches and a local .env', async () => {
        const files = source({
            listed: async () => [],
            files: { '.env': '', '.DS_Store': '', 'src/.cache/e.ts': '', 'node_modules/x/e.js': '', 'src/e.ts': '' },
        });

        expect(await files('e')).toEqual(['src/e.ts']);
    });

    it('has the hidden files git tracks after regular files, and treats visible doc dot-folders like regular files', async () => {
        // The project's list answers for the words, as the daemon's does.
        const tracked = ['.briefback/acp/plan.md', '.github/workflows/ci.yml', 'plan.md', 'src/plan-view.ts'];
        const files = source({
            listed: async (_project, query) =>
                tracked
                    .filter(path => query.split(/\s+/).every(word => path.includes(word)))
                    .map(path => ({ folderId: FOLDER.id, path })),
            files: { '.briefback/acp/plan.md': '', 'plan.md': '', 'src/plan-view.ts': '', '.DS_Store': '' },
        });

        // Typed nearly as it is written, the file is the one.
        expect(await files('acp/plan.md')).toEqual(['.briefback/acp/plan.md']);
        expect(await files('workflows ci')).toEqual(['.github/workflows/ci.yml']);

        // Shortest path first among non-hidden files whose name starts with the word.
        expect(await files('plan')).toEqual(['plan.md', 'src/plan-view.ts', '.briefback/acp/plan.md']);
    });

    it("do not have what the project's list has in a folder of dependencies, which is vendored code, nor the files the system's file manager leaves", async () => {
        const files = source({
            listed: async () =>
                ['node_modules/x/e.js', '.DS_Store', 'docs/Thumbs.db', 'src/e.js'].map(path => ({
                    folderId: FOLDER.id,
                    path,
                })),
            files: { 'src/e.js': '' },
        });

        expect(await files('e')).toEqual(['src/e.js']);
    });

    it('are the answer of the one list that came, when the other failed', async () => {
        const treeOnly = source({
            listed: async () => Promise.reject(new Error('not a repository')),
            files: { 'a.ts': '' },
        });

        expect(await treeOnly('a')).toEqual(['a.ts']);

        const listOnly = source({ listed: async () => [{ folderId: FOLDER.id, path: 'b.ts' }] });

        expect(await listOnly('b')).toEqual(['b.ts']);
    });

    it('fail when both lists do', async () => {
        const files = source({ listed: async () => Promise.reject(new Error('down')) });

        await expect(files('a')).rejects.toThrow('down');
    });
});

describe('the palette over a worktree', () => {
    const FOLDER = { id: 'f1', path: '/Users/dev/web' } as ProjectFolder;
    const WORKSPACE: ChatWorkspace = {
        id: 'wks_1',
        folderId: 'f1',
        path: '/Users/dev/Clowdy/workspaces/web/ab12cd34/web',
        branch: 'clowdy/ab12cd34',
        managed: true,
        ready: true,
    };
    const project = {
        id: 'p1' as ProjectId,
        chats: new Map(),
        runs: new Map(),
        project: { folders: [FOLDER] },
    } as unknown as ProjectState;

    function over(workspace: ChatWorkspace) {
        const getProjectFiles = vi.fn(async () => [{ folderId: FOLDER.id, path: 'src/weekend.ts' }]);
        const fileSystem = vi.fn(() => new MemoryFileSystem({ 'src/weekend.ts': 'export const surcharge = 1;\n' }));
        const root = {
            transport: { getProjectFiles, fileSystem },
            transportFor(this: { transport: import('../../daemon/transport').Transport }) {
                return this.transport;
            },
            projects: [],
        } as unknown as RootStore;

        return {
            source: quickSearchSource(root, project, { folder: FOLDER, workspace }),
            getProjectFiles,
            fileSystem,
        };
    }

    it('asks for the files of the worktree, and for the file system of it', async () => {
        const { source, getProjectFiles, fileSystem } = over(WORKSPACE);

        expect(await source.files('weekend')).toEqual(['src/weekend.ts']);
        expect(getProjectFiles).toHaveBeenCalledWith('p1', 'weekend', 100, 'wks_1');
        expect(fileSystem).toHaveBeenCalledWith('p1', 'f1', 'wks_1');
    });

    it("lists nothing for a worktree that is not made yet, and asks for nothing: it is no reason to show the folder's own checkout", async () => {
        const { source, getProjectFiles, fileSystem } = over({ ...WORKSPACE, ready: false });

        expect(await source.files('weekend')).toEqual([]);
        expect(await source.text('surcharge')).toEqual({ files: [], truncated: false });
        expect(getProjectFiles).not.toHaveBeenCalled();
        expect(fileSystem).not.toHaveBeenCalled();
    });
});

describe("the palette over the fixture's worktree of Car Rental", () => {
    let store: Root;

    beforeEach(async () => {
        localStorage.clear();
        store = new Root(new FixtureTransport({ data: withFixtureWorkspace(createFixtureData()) }));
        await store.load();
        store.selectProject(FIXTURE_PROJECT_ID);
    });

    afterEach(() => {
        filesStoreOf(store).dispose();
        store.dispose();
        localStorage.clear();
    });

    const sourceOf = (chatId?: string) => {
        const project = store.selectedProject!;
        const chat = chatId ? project.chats.get(chatId) : undefined;

        return quickSearchSource(
            store,
            project,
            chat ? chatPlace(project.project.folders, chat) : { folder: project.project.folders[0]! }
        );
    };

    it("finds a file and a plan that only the worktree has, and not in the folder's own checkout", async () => {
        const worktree = sourceOf(FIXTURE_WORKSPACE_CHAT_ID);
        const own = sourceOf();

        expect(await worktree.files('weekend')).toContain('src/booking/weekend.ts');
        expect(await worktree.files('surcharge')).toEqual(['.briefback/weekend-surcharge/plan.md']);
        expect(await own.files('surcharge')).toEqual([]);

        // What both have is found in both.
        expect(await worktree.files('price')).toContain('src/booking/price.ts');
        expect(await own.files('price')).toContain('src/booking/price.ts');
    });

    it("searches the text of the worktree's files", async () => {
        const worktree = sourceOf(FIXTURE_WORKSPACE_CHAT_ID);
        const own = sourceOf();

        expect((await worktree.text('weekendSurcharge')).files.map(file => file.path)).toEqual([
            '.briefback/weekend-surcharge/plan.md',
            'src/booking/weekend.ts',
        ]);
        expect((await own.text('weekendSurcharge')).files).toEqual([]);

        worktree.dispose?.();
        own.dispose?.();
    });

    it('does not poll ServersStore until commands are read, and stops observing on dispose', async () => {
        const project = store.selectedProject!;
        const listServers = vi.spyOn(store.transport, 'listServers');
        const filesOnly = quickSearchSource(store, project, { folder: project.project.folders[0]! });

        await filesOnly.files('price');
        expect(listServers).not.toHaveBeenCalled();

        const withCommands = quickSearchSource(store, project, { folder: project.project.folders[0]! });

        withCommands.commands?.('');
        await vi.waitFor(() => expect(listServers).toHaveBeenCalledOnce());

        withCommands.dispose?.();
    });
});
