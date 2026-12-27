import { spawn } from 'node:child_process';
import { HOSTED_BROWSER_AUTO_SIZE } from '@clowdy/protocol';

import { unavailable } from '../errors';
import { CdpPipe } from './cdp-pipe';
import { HostedTab } from './hosted-tab';
import { prepareBrowserLaunch } from './launch-profile';

const { width: WIDTH, height: HEIGHT } = HOSTED_BROWSER_AUTO_SIZE;
const CHROMIUM_ROOT_REFUSAL = 'Running as root without --no-sandbox is not supported';

/** Starts Chromium with its own empty profile and returns its only page. */
export async function launchHostedTab(
    executable: string,
    useSystemUser: boolean,
    signal: AbortSignal,
    onClose: () => void
): Promise<HostedTab> {
    const { program, prefix, profile, dispose } = await prepareBrowserLaunch(executable, useSystemUser, signal);
    let pipe: CdpPipe | undefined;
    let rootRefused = false;
    let ready = false;
    try {
        signal.throwIfAborted();
        const child = spawn(
            program,
            [
                ...prefix,
                '--headless',
                '--remote-debugging-pipe',
                `--user-data-dir=${profile}`,
                `--window-size=${WIDTH},${HEIGHT}`,
                '--no-first-run',
                '--disable-background-networking',
                'about:blank',
            ],
            {
                cwd: profile,
                detached: true,
                env: { HOME: profile, LANG: 'C.UTF-8', PATH: '/usr/bin:/bin' },
                stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'],
            }
        );
        // Recognize Chrome’s refusal without retaining or forwarding its stderr. An explicit launcher can drop privileges.
        let stderrTail = '';
        child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
            if (rootRefused) return;
            const output = stderrTail + chunk;
            rootRefused = output.includes(CHROMIUM_ROOT_REFUSAL);
            stderrTail = output.slice(1 - CHROMIUM_ROOT_REFUSAL.length);
        });
        // During startup the request owns cleanup so the browser's diagnostic can reach the caller.
        pipe = new CdpPipe(child, dispose, signal, () => {
            if (ready) onClose();
        });
        const { targetInfos } = (await pipe.send('Target.getTargets')) as {
            targetInfos?: { targetId: string; type: string; url: string }[];
        };
        const targetId = targetInfos?.find(target => target.type === 'page' && target.url === 'about:blank')?.targetId;
        if (typeof targetId !== 'string') throw unavailable('The device browser didn’t create a page');
        const { sessionId } = await pipe.send('Target.attachToTarget', { targetId, flatten: true });
        if (typeof sessionId !== 'string') throw unavailable('The device browser didn’t open a page');
        await pipe.send('Browser.setDownloadBehavior', { behavior: 'deny' });
        const { product } = await pipe.send('Browser.getVersion');
        const chromeMajor = typeof product === 'string' ? /\/(\d+)/.exec(product)?.[1] : undefined;
        const tab = new HostedTab(pipe, targetId, sessionId, chromeMajor ?? '120');
        await pipe.send('Page.enable', {}, sessionId);
        await tab.viewport(null);
        pipe.stopped.throwIfAborted();
        ready = true;
        return tab;
    } catch {
        if (pipe) await pipe.close();
        else await dispose();
        if (rootRefused) {
            throw unavailable('Run the Clowdy daemon as a non-root user to open Chromium', {
                reason: 'browser_running_as_root',
            });
        }
        throw unavailable('Couldn’t start Chromium with its sandbox on this device');
    }
}
