import { app, BrowserWindow, session } from 'electron';

process.on('uncaughtException', error => {
    console.error(error);
    process.exit(1);
});
process.on('unhandledRejection', error => {
    console.error(error);
    process.exit(1);
});

void app.whenReady().then(async () => {
    app.setActivationPolicy('accessory');
    const [{ BrowserViews }, { BrowserAgent }, { BrowserControl }] = await Promise.all([
        import('../src/main/browser/browser'),
        import('../src/main/browser/browserAgent'),
        import('../src/main/browser/browserControl'),
    ]);
    const window = new BrowserWindow({ show: false, x: -3000, y: 0, width: 600, height: 400, focusable: false });
    window.setOpacity(0);
    window.setIgnoreMouseEvents(true);
    await window.loadURL('data:text/html,<html><body></body></html>');
    window.showInactive();
    const views = new BrowserViews(window, session.fromPartition('socket-check'), () => {});
    views.execute({ type: 'space', space: process.env.CLOWDY_CHECK_SPACE ?? '' });
    views.execute({ type: 'bounds', bounds: { x: 0, y: 0, width: 600, height: 368 } });
    // Test-only command: reload the selected WebContents independently of an agent action.
    process.stdin.on('data', data => {
        if (data.toString().trim() !== 'reload') return;
        const selected = views.state().selectedId;
        if (selected) {
            views.agentTab(process.env.CLOWDY_CHECK_SPACE ?? '', selected).contents.reload();
            process.stdout.write(`${selected}\n`);
        }
    });
    const agent = new BrowserAgent((id, state) => control.state(id, state));
    const control = new BrowserControl(
        id => agent.end(id),
        async request => {
            const result = await agent.execute(request, views);
            if (request.action.type === 'open') {
                const selected = views.state().selectedId;
                if (selected) views.agentTab(request.spaceId, selected).contents.setBackgroundThrottling(false);
            }
            return result;
        },
        () => agent.endAll()
    );
    control.setDaemon({ url: process.env.CLOWDY_CHECK_URL ?? '', token: process.env.CLOWDY_CHECK_TOKEN ?? '' }, false);
    process.on('SIGTERM', () => {
        control.close();
        window.destroy();
        app.quit();
    });
});
