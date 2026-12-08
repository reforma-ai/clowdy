import { join, resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { BrowserDownloads, downloadFileName, freeDownloadPath } from './browserDownloads';

import type { BaseWindow } from 'electron';
import type { DownloadNotice } from '../../shared/browserDownloads';

describe('download file names', () => {
    it('keeps an ordinary name and strips what a folder cannot hold', () => {
        expect(downloadFileName('report.pdf')).toBe('report.pdf');
        expect(downloadFileName('../../etc/passwd')).toBe('passwd');
        expect(downloadFileName('C:\\temp\\a<b>.txt')).toBe('a_b_.txt');
        expect(downloadFileName('..hidden. ')).toBe('hidden');
        expect(downloadFileName('...')).toBe('download');
        expect(downloadFileName('')).toBe('download');
    });

    it('takes the first free name in a folder', () => {
        const directory = resolve('d');
        const taken = new Set([join(directory, 'report.pdf'), join(directory, 'report (1).pdf')]);
        const isTaken = (path: string) => taken.has(path);

        expect(freeDownloadPath(directory, 'report.pdf', isTaken)).toBe(join(directory, 'report (2).pdf'));
        expect(freeDownloadPath(directory, 'other.pdf', isTaken)).toBe(join(directory, 'other.pdf'));
        expect(freeDownloadPath(directory, 'archive.tar.gz', path => path === join(directory, 'archive.tar.gz'))).toBe(
            join(directory, 'archive.tar (1).gz')
        );
        expect(freeDownloadPath(directory, 'README', path => path === join(directory, 'README'))).toBe(
            join(directory, 'README (1)')
        );
    });
});

const downloadsDirectory = resolve('home', 'me', 'Downloads');
const chosenDirectory = resolve('work', 'files');

function setup(files: string[] = []) {
    const notices: DownloadNotice[] = [];
    const makeDirectory = vi.fn();
    const downloads = new BrowserDownloads({
        defaultDirectory: () => downloadsDirectory,
        exists: path => files.includes(path),
        makeDirectory,
        notify: (_window, notice) => notices.push(notice),
    });
    const window = {} as BaseWindow;
    const item = (name: string) => {
        let done: ((event: unknown, state: 'completed' | 'cancelled' | 'interrupted') => void) | undefined;

        return {
            getFilename: () => name,
            setSavePath: vi.fn(),
            once: (_event: 'done', listener: NonNullable<typeof done>) => void (done = listener),
            finish: (state: 'completed' | 'cancelled' | 'interrupted') => done?.({}, state),
        };
    };

    return { downloads, notices, makeDirectory, window, item };
}

describe('saving downloads', () => {
    it('asks until the window has said otherwise', () => {
        const { downloads, window, item } = setup();
        const file = item('a.txt');

        expect(downloads.save(file, window)).toBe(false);
        expect(file.setSavePath).not.toHaveBeenCalled();
    });

    it('asks when the person wants to be asked', () => {
        const { downloads, window, item } = setup();
        const file = item('a.txt');
        downloads.configure({ askWhere: true, directory: null });

        expect(downloads.save(file, window)).toBe(false);
    });

    it('puts a file in the Downloads folder under its own name, and tells the window when it is there', () => {
        const { downloads, notices, window, item } = setup([join(downloadsDirectory, 'a.txt')]);
        const file = item('a.txt');

        expect(downloads.configure({ askWhere: false, directory: null })).toBe(downloadsDirectory);
        expect(downloads.save(file, window)).toBe(true);
        expect(file.setSavePath).toHaveBeenCalledExactlyOnceWith(join(downloadsDirectory, 'a (1).txt'));

        file.finish('completed');

        expect(notices).toEqual([{ state: 'completed', id: expect.any(String), name: 'a (1).txt' }]);
        const [notice] = notices;
        expect(notice?.state === 'completed' && downloads.pathOf(notice.id)).toBe(
            join(downloadsDirectory, 'a (1).txt')
        );
    });

    it('uses the folder the person chose, and makes it when it is gone', () => {
        const { downloads, makeDirectory, window, item } = setup();
        const file = item('a.txt');
        downloads.configure({ askWhere: false, directory: chosenDirectory });

        expect(downloads.save(file, window)).toBe(true);
        expect(makeDirectory).toHaveBeenCalledExactlyOnceWith(chosenDirectory);
        expect(file.setSavePath).toHaveBeenCalledExactlyOnceWith(join(chosenDirectory, 'a.txt'));
    });

    it('does not give two downloads that run together the same name', () => {
        const { downloads, window, item } = setup();
        const first = item('a.txt');
        const second = item('a.txt');
        downloads.configure({ askWhere: false, directory: null });

        downloads.save(first, window);
        downloads.save(second, window);

        expect(second.setSavePath).toHaveBeenCalledExactlyOnceWith(join(downloadsDirectory, 'a (1).txt'));

        // The name is free again once its download ended without a file.
        first.finish('cancelled');
        const third = item('a.txt');
        downloads.save(third, window);
        expect(third.setSavePath).toHaveBeenCalledExactlyOnceWith(join(downloadsDirectory, 'a.txt'));
    });

    it('reports a failed download, and nothing for a cancelled one', () => {
        const { downloads, notices, window, item } = setup();
        const failed = item('a.txt');
        const cancelled = item('b.txt');
        downloads.configure({ askWhere: false, directory: null });
        downloads.save(failed, window);
        downloads.save(cancelled, window);

        failed.finish('interrupted');
        cancelled.finish('cancelled');

        expect(notices).toEqual([{ state: 'failed', name: 'a.txt' }]);
    });

    it('asks when the folder cannot be made', () => {
        const { downloads, makeDirectory, window, item } = setup();
        makeDirectory.mockImplementation(() => {
            throw new Error('EACCES');
        });
        const file = item('a.txt');
        downloads.configure({ askWhere: false, directory: '/nowhere' });

        expect(downloads.save(file, window)).toBe(false);
        expect(file.setSavePath).not.toHaveBeenCalled();
    });

    it('forgets the oldest saved files after fifty', () => {
        const { downloads, notices, window, item } = setup();
        downloads.configure({ askWhere: false, directory: null });

        for (let n = 0; n < 51; n++) {
            const file = item(`f${n}.txt`);
            downloads.save(file, window);
            file.finish('completed');
        }

        const ids = notices.flatMap(notice => (notice.state === 'completed' ? [notice.id] : []));
        expect(downloads.pathOf(ids[0]!)).toBeUndefined();
        expect(downloads.pathOf(ids[50]!)).toBe(join(downloadsDirectory, 'f50.txt'));
    });
});
