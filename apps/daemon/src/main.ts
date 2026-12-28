import { startBackgroundUpdates } from '../server/auto-update-background';
import { loadConfig } from './config';
import { startDaemon } from './daemon';
import { errorMessage } from './errors';
import { systemSleepBlocker } from './power';
import { windowsGitDirectories } from './process/env';
import { PROVIDERS } from './providers/builtin';

import type { Daemon } from './daemon';

let daemon: Daemon;

// Git for Windows may be installed after the daemon starts, before it can inherit the new PATH.
if (process.platform === 'win32') {
    process.env.PATH = [process.env.PATH, ...windowsGitDirectories(process.env)].filter(Boolean).join(';');
}

try {
    daemon = await startDaemon(loadConfig(process.env, process.platform, PROVIDERS), {
        enableRemoteBrowserControl: true,
        // A Mac has an agent of its own that shows which program asks; a stand-in before it would hide that.
        enableSshAgentRelay: process.platform === 'linux',
        onShutdown: () => process.exit(0),
        sleepBlocker: systemSleepBlocker(),
    });
} catch (error) {
    console.error(`clowdy-daemon: ${errorMessage(error)}`);
    process.exit(1);
}

console.log(
    `Clowdy daemon ${daemon.info.pid} listening on http://127.0.0.1:${daemon.info.port} (protocol ${daemon.info.protocol})`
);
startBackgroundUpdates();

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => {
        void daemon.stop().finally(() => process.exit(0));
    });
}
