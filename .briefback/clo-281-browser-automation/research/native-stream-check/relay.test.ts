// A disposable backend, an enrolled daemon and a Space, kept up until the check writes `stop` into its folder.
import { existsSync, renameSync, writeFileSync } from 'node:fs';
import { test } from 'bun:test';

import { closeFixtures, fixture } from '../../../../apps/daemon/test/backend-workspace-fixture';
import { openFolder } from '../../../../apps/daemon/test/fs-helpers';

const directory = process.env.CLOWDY_TABS_CHECK_DIR!;

test('relay for the desktop tabs check', async () => {
    const f = await fixture({}, { web: { respond: () => undefined } });
    try {
        const { project } = openFolder(f.h);
        const file = `${directory}/connection.json`;
        writeFileSync(
            `${file}.new`,
            JSON.stringify({
                backendUrl: f.url,
                token: f.client.token,
                machineId: f.machine.id,
                projectId: project.id,
                daemon: { url: `http://127.0.0.1:${f.h.daemon.info.port}`, token: f.h.daemon.info.token },
            })
        );
        renameSync(`${file}.new`, file);
        while (!existsSync(`${directory}/stop`)) await Bun.sleep(100);
    } finally {
        await closeFixtures();
    }
}, 180_000);
