import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';

import { firefoxOrigin, readFirefoxOriginStorage, validSnappy } from './firefox-storage';

describe('Firefox site storage', () => {
    it('reads first-party UTF-8, raw UTF-16 and compressed values without changing them', () => {
        const db = new DatabaseSync(':memory:');
        db.exec(`pragma user_version=80; create table database (origin text); insert into database values ('https://example.com');
            create table data (key text, utf16_length integer, conversion_type integer, compression_type integer, value blob);`);
        const insert = db.prepare('insert into data values (?, ?, ?, ?, ?)');
        insert.run('empty', 0, 1, 0, '');
        insert.run('utf8', 2, 1, 0, Buffer.from('é!'));
        insert.run('surrogate', 1, 0, 0, Buffer.from([0x00, 0xd8]));
        insert.run('compressed', 5, 1, 1, Buffer.from([5, 16, 104, 101, 108, 108, 111]));
        insert.run('invalid', 5, 1, 1, Buffer.from([5, 252]));
        expect(readFirefoxOriginStorage(db, 'https+++example.com')).toEqual({
            origin: 'https://example.com',
            entries: [
                ['empty', ''],
                ['utf8', 'é!'],
                ['surrogate', '\ud800'],
                ['compressed', 'hello'],
            ],
            skipped: 1,
        });
        db.close();
    });

    it('rejects mismatched, attributed and non-web origins', () => {
        expect(firefoxOrigin('https://example.com', 'https+++other.example')).toBeNull();
        expect(
            firefoxOrigin('https://example.com^partitionKey=%28https%2Cother.example%29', 'https+++example.com')
        ).toBeNull();
        expect(firefoxOrigin('file:///private', 'file++++private')).toBeNull();
        expect(firefoxOrigin('http://127.0.0.1:1234', 'http+++127.0.0.1+1234')).toBeNull();
        expect(firefoxOrigin('https://xn--bcher-kva.example', 'https+++xn--bcher-kva.example')).toBe(
            'https://xn--bcher-kva.example'
        );
        expect(firefoxOrigin('http://test+1234', 'http+++test+1234')).toBeNull();
    });

    it('rejects malformed or oversized compressed values', () => {
        expect(validSnappy(Buffer.from([5, 252]))).toBe(false);
        expect(validSnappy(Buffer.from([0x81, 0x80, 0x80, 0x04]))).toBe(false);
        expect(validSnappy(Buffer.from([5, 16, 104, 101, 108, 108, 111]))).toBe(true);
    });
});
