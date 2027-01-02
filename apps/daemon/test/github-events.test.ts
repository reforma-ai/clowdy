import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { MAX_INTEGRATION_EVENT_BYTES, MAX_INTEGRATION_EVENTS_PER_MINUTE } from '@clowdy/protocol';

import {
    commentEvent,
    installationEvent,
    pingEvent,
    pullRequestEvent,
} from '../../../packages/integrations/src/github/payloads';
import { DIALECTS } from './automation-store-fixture';
import { cleanup, closeFixtures } from './backend-workspace-fixture';
import { withGitHub } from './github-module-fixture';

afterEach(closeFixtures);

const kept = (d: Awaited<ReturnType<typeof withGitHub>>) =>
    d.rows<{ connectionId: string; deliveryId: string }>(
        'SELECT "connectionId", "deliveryId" FROM integration_events ORDER BY "connectionId", position'
    );

describe.each(DIALECTS)('the shared address of GitHub on %s', dialect => {
    test('an event comes to the connection of its installation, and counts once', async () => {
        const d = await withGitHub(dialect);
        const acme = await d.bind();
        const globex = await d.bind(12, d.org.id, 'globex');
        await d.automate();
        d.ok(await d.alice('POST', 'folders', { name: 'theirs', gitUrl: 'https://github.com/globex/app.git' }));
        await d.automate({ connection: 'globex' }, { name: 'Other', where: { device: 'Laptop', folder: 'theirs' } });

        const event = pullRequestEvent('opened');
        expect(await d.deliver(event, { delivery: 'first' })).toEqual({ status: 200, text: '{"ok":true}' });
        expect((await d.deliver(event, { delivery: 'first' })).status).toBe(200);
        // The ID of the delivery is not signed.
        expect((await d.deliver(event, { delivery: 'second' })).status).toBe(200);
        expect(await kept(d)).toEqual([{ connectionId: acme, deliveryId: 'first' }]);
        await d.deliver(pullRequestEvent('opened', {}, {}, { installation: 12 }), { delivery: 'third' });
        expect((await kept(d)).map(({ connectionId }) => connectionId).sort()).toEqual([acme, globex].sort());
        // What nobody waits for is only seen.
        await d.deliver(commentEvent('@clowdy-test look'));
        expect(await kept(d)).toHaveLength(2);
    });

    test('what GitHub did not sign is refused, whatever it says', async () => {
        const d = await withGitHub(dialect);
        await d.bind();
        await d.automate();
        const event = pullRequestEvent('opened');
        const signature = (value: string | undefined) => ({ headers: { 'x-hub-signature-256': value } });
        for (const more of [
            { secret: 'guess' },
            signature(undefined),
            signature('sha256=00'),
            signature(`sha1=${'0'.repeat(40)}`),
            signature(`sha256=${'0'.repeat(64)}`),
        ])
            expect((await d.deliver(event, more)).status).toBe(401);
        const large = { ...event, payload: { ...event.payload, more: 'x'.repeat(MAX_INTEGRATION_EVENT_BYTES) } };
        expect((await d.deliver(large)).status).toBe(413);
        expect((await d.deliver({ event: 'pull_request', payload: { installation: { id: 11 } } })).status).toBe(400);
        expect(await kept(d)).toEqual([]);
        expect(await d.rows('SELECT "lastEventAt" FROM integration_connections')).toEqual([{ lastEventAt: null }]);
    });

    test('an installation that nobody connected is answered and leaves nothing', async () => {
        const d = await withGitHub(dialect);
        await d.bind();
        await d.automate();
        const log = spyOn(console, 'error').mockImplementation(() => undefined);
        cleanup.push(() => log.mockRestore());
        for (const event of [pullRequestEvent('opened', {}, {}, { installation: 99 }), pingEvent, installationEvent])
            expect(await d.deliver(event)).toEqual({ status: 200, text: '{"ok":true}' });
        expect(await kept(d)).toEqual([]);
        expect(log).not.toHaveBeenCalled();
    });

    test('an installation that floods is held back alone', async () => {
        const d = await withGitHub(dialect);
        await d.bind();
        await d.bind(12, d.org.id, 'globex');
        const flood = (installation: number) => d.deliver(pullRequestEvent('closed', {}, {}, { installation }));
        for (let sent = 0; sent < MAX_INTEGRATION_EVENTS_PER_MINUTE; sent += 50)
            expect(
                new Set((await Promise.all(Array.from({ length: 50 }, () => flood(12)))).map(({ status }) => status))
            ).toEqual(new Set([200]));
        expect((await flood(12)).status).toBe(429);
        expect((await flood(11)).status).toBe(200);
        // One that nobody connected has its own limit too.
        await Promise.all(Array.from({ length: MAX_INTEGRATION_EVENTS_PER_MINUTE }, () => flood(99)));
        expect((await flood(99)).status).toBe(429);
        expect((await flood(11)).status).toBe(200);
    });

    test('two Organizations never have one installation', async () => {
        const d = await withGitHub(dialect);
        await d.bind();
        const other = await d.store.db.write(tx => d.store.createTeam(tx, d.admin.principal, 'Second', d.user.id));
        await expect(d.bind(11, other.id)).rejects.toThrow();
        expect(await d.rows('SELECT "accountKey" FROM integration_connections')).toEqual([{ accountKey: '11' }]);
    });
});
