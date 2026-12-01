import { afterAll, expect, test } from 'bun:test';
import { join } from 'node:path';

import { openDatabase } from '../src/db/connection';
import { MIGRATIONS } from '../src/db/migrations';
import { deleteTaskLocation, insertTaskLocation, locationsOfTask, updateTaskLocation } from '../src/db/taskLocations';
import { cleanTempDirs, tempDir } from './helpers';

afterAll(cleanTempDirs);

test('upgrading existing tasks starts empty and individual places persist independently', () => {
    const path = join(tempDir(), 'locations.sqlite');
    let db = openDatabase(
        path,
        MIGRATIONS.filter(migration => migration.version <= 39)
    );

    db.run("INSERT INTO projects (id, name, task_prefix, created_at) VALUES ('p', 'P', 'P', 1)");
    db.run("INSERT INTO task_statuses (id, project_id, name, category, position) VALUES ('s', 'p', 'Todo', 'todo', 1)");
    db.run(
        "INSERT INTO tasks (id, project_id, number, title, status_id, created_by, created_at, updated_at) VALUES ('t', 'p', 1, 'T', 's', '{}', 1, 1)"
    );
    db.close();
    db = openDatabase(path);
    expect(locationsOfTask(db, 't')).toEqual([]);
    insertTaskLocation(db, {
        id: 'a',
        taskId: 't',
        chatId: 'chat-a',
        path: '/missing',
        prUrl: 'https://example.com/pr/1',
    });
    insertTaskLocation(db, { id: 'b', taskId: 't', chatId: 'chat-b', path: '/other' });
    db.close();
    db = openDatabase(path);
    expect(locationsOfTask(db, 't')).toEqual([
        { id: 'a', taskId: 't', chatId: 'chat-a', path: '/missing', prUrl: 'https://example.com/pr/1' },
        { id: 'b', taskId: 't', chatId: 'chat-b', path: '/other' },
    ]);
    expect(updateTaskLocation(db, { id: 'a', taskId: 't', chatId: 'chat-a', path: '/new' })).toBe(true);
    expect(deleteTaskLocation(db, 'other-task', 'b')).toBe(false);
    expect(locationsOfTask(db, 't')).toEqual([
        { id: 'a', taskId: 't', chatId: 'chat-a', path: '/new' },
        { id: 'b', taskId: 't', chatId: 'chat-b', path: '/other' },
    ]);
    expect(deleteTaskLocation(db, 't', 'a')).toBe(true);
    expect(locationsOfTask(db, 't')).toEqual([{ id: 'b', taskId: 't', chatId: 'chat-b', path: '/other' }]);
    db.close();
});
