import { describe, expect, it } from 'vitest';

import { promptCacheLifetime } from './promptCache';

describe('promptCacheLifetime', () => {
    it('is an hour for Claude and half an hour for Codex', () => {
        expect(promptCacheLifetime('claude')).toBe(60 * 60_000);
        expect(promptCacheLifetime('codex')).toBe(30 * 60_000);
    });

    it('is unknown for an agent whose provider does not say, whatever its id looks like', () => {
        expect(promptCacheLifetime('cursor')).toBeUndefined();
        expect(promptCacheLifetime('fake')).toBeUndefined();
        expect(promptCacheLifetime('constructor')).toBeUndefined();
    });
});
