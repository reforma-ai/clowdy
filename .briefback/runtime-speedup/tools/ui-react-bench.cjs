/**
 * Compare unminified development and production React in two otherwise identical fixture builds
 * Build recipes and measured medians: ../research/ui-react.md
 * Run with the Electron binary, never Node or Bun:
 * node_modules/electron/dist/Electron.app/Contents/MacOS/Electron .briefback/runtime-speedup/tools/ui-react-bench.cjs
 * CLOWDY_UI_BENCH_DIR (default /tmp/clowdy-ui-speedup) contains react-dev/ and react-prod/
 * The benchmark serves them on isolated ports 5408/5409 and uses its own Electron profile
 */
const { app, BrowserWindow } = require('electron');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const benchDir = process.env.CLOWDY_UI_BENCH_DIR ?? '/tmp/clowdy-ui-speedup';
app.setPath('userData', path.join(benchDir, 'react-profile'));
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
app.commandLine.appendSwitch('remote-debugging-port', '9408');
app.on('window-all-closed', () => {});
const sleep = ms => new Promise(r => setTimeout(r, ms));
const roots = ['dev', 'prod'];
const servers = roots.map((mode, i) =>
    http
        .createServer((req, res) => {
            const f = path.join(benchDir, 'react-' + mode, new URL(req.url, 'http://localhost').pathname);
            try {
                const file = fs.statSync(f).isDirectory() ? path.join(f, 'index.html') : f;
                res.setHeader(
                    'Content-Type',
                    file.endsWith('.js')
                        ? 'text/javascript'
                        : file.endsWith('.css')
                          ? 'text/css'
                          : file.endsWith('.html')
                            ? 'text/html'
                            : 'application/octet-stream'
                );
                res.end(fs.readFileSync(file));
            } catch {
                res.statusCode = 404;
                res.end();
            }
        })
        .listen(5408 + i, '127.0.0.1')
);

const setup = async () => {
    const root = window.__clowdy.root;
    const style = document.createElement('style');
    style.textContent = '*,*::before,*::after {animation:none!important;transition:none!important}';
    document.head.append(style);
    const original = Element.prototype.setAttribute;
    Element.prototype.setAttribute = function (n, v) {
        if (n !== 'data-ring-angle') return original.call(this, n, v);
    };
    const text =
        '## Benchmark answer\n\nA representative paragraph with **emphasis**, a [link](https://example.com), and inline `code`.\n\n| Item | Result |\n| --- | --- |\n| One | Ready |\n| Two | Ready |\n\n```typescript\nexport const answer = (input: number) => input * 2;\n```\n\n'.repeat(
            3
        );
    for (const id of ['c-1', 'c-2']) {
        const chat = root.selectedProject.chats.get(id),
            stream = root.streams.of(chat.orchestratorRunId);
        await stream.load();
        stream.truncate(0);
        for (let i = 0; i < 12; i++) {
            stream.upsert({
                id: id + '-user-' + i,
                runId: chat.orchestratorRunId,
                seq: i * 2,
                at: Date.now() - 10000,
                body: { kind: 'user', text: 'Explain benchmark ' + i },
            });
            stream.upsert({
                id: id + '-answer-' + i,
                runId: chat.orchestratorRunId,
                seq: i * 2 + 1,
                at: Date.now() - 9000,
                body: { kind: 'assistant', text, done: true },
            });
        }
    }
    window.__reactBenchmark = { root, text };
    root.selectedProjectUi.openChat('c-1');
    await new Promise(r => setTimeout(r, 1500));
    return { charsPerAnswer: text.length, turns: 12 };
};
const switches = async () => {
    const root = window.__reactBenchmark.root;
    for (let i = 0; i < 30; i++) {
        root.selectedProjectUi.openChat(i % 2 ? 'c-1' : 'c-2');
        await new Promise(requestAnimationFrame);
        await new Promise(requestAnimationFrame);
    }
    return 30;
};
const streaming = async () => {
    const { root, text } = window.__reactBenchmark;
    root.selectedProjectUi.openChat('c-1');
    const runId = root.selectedProject.chats.get('c-1').orchestratorRunId,
        stream = root.streams.of(runId);
    for (let i = 0; i < 60; i++) {
        stream.upsert({
            id: 'bench-stream',
            runId,
            seq: 24,
            at: Date.now(),
            body: { kind: 'assistant', text: text + '\n\n' + 'Extra streaming words. '.repeat(i + 1), done: false },
        });
        await new Promise(requestAnimationFrame);
        await new Promise(requestAnimationFrame);
    }
    return 60;
};
const results = [];
app.whenReady()
    .then(async () => {
        for (let repeat = 0; repeat < 3; repeat++)
            for (const [mode, index] of roots.map((m, i) => [m, i])) {
                const w = new BrowserWindow({
                    width: 1440,
                    height: 900,
                    show: false,
                    webPreferences: { backgroundThrottling: false },
                });
                const c = w.webContents;
                c.on('console-message', ({ level, message }) => {
                    if (level === 'error') console.error(mode, message);
                });
                await w.loadURL(`http://127.0.0.1:${5408 + index}/?fixtures=static&chat=c-1`);
                await sleep(1500);
                await c.executeJavaScript(`(${setup.toString()})()`);
                c.debugger.attach('1.3');
                await c.debugger.sendCommand('Performance.enable');
                for (const [name, work] of [
                    ['switches', switches],
                    ['streaming', streaming],
                ]) {
                    const metrics = async () =>
                        Object.fromEntries(
                            (await c.debugger.sendCommand('Performance.getMetrics')).metrics.map(m => [m.name, m.value])
                        );
                    const before = await metrics();
                    const count = await c.executeJavaScript(`(${work.toString()})()`);
                    await sleep(150);
                    const after = await metrics();
                    const row = {
                        repeat,
                        mode,
                        name,
                        count,
                        wallMs: (after.Timestamp - before.Timestamp) * 1000,
                        scriptMs: (after.ScriptDuration - before.ScriptDuration) * 1000,
                        taskMs: (after.TaskDuration - before.TaskDuration) * 1000,
                        styleMs: (after.RecalcStyleDuration - before.RecalcStyleDuration) * 1000,
                        layoutMs: (after.LayoutDuration - before.LayoutDuration) * 1000,
                    };
                    results.push(row);
                    console.log(JSON.stringify(row));
                    fs.writeFileSync(path.join(benchDir, 'react-results.json'), JSON.stringify(results, null, 2));
                }
                c.debugger.detach();
                w.destroy();
            }
        app.exit(0);
    })
    .catch(e => {
        console.error(e);
        app.exit(1);
    });
