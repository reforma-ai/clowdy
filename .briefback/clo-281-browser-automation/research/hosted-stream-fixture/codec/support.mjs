// Asks the disposable Chromium which codecs its WebCodecs and MediaSource can decode and encode.
// Picture-support check only (CLO-1018): no page content, no transport.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { WebSocket } from 'ws';

// WebCodecs needs a secure context: serve a blank page from localhost.
const site = createServer((request, response) => response.writeHead(200, { 'Content-Type': 'text/html' }).end('<!doctype html><title>probe</title>'));
site.listen(0, '127.0.0.1');
await once(site, 'listening');

const profile = await mkdtemp('/tmp/clo1018-support-');
const browser = spawn('/usr/lib/chromium/chromium-headless-shell', [
    '--headless', '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', 'about:blank',
], { stdio: ['ignore', 'ignore', 'pipe'] });
const endpoint = await new Promise(resolve => {
    let log = '';
    browser.stderr.setEncoding('utf8').on('data', chunk => {
        log += chunk;
        const match = log.match(/DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[^\s]+)/);
        if (match) resolve(match[1]);
    });
});
const socket = new WebSocket(endpoint);
await once(socket, 'open');
let seq = 0;
const pending = new Map();
socket.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data);
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    message.error ? request.reject(new Error(message.error.message)) : request.resolve(message.result);
});
const send = (method, params = {}, sessionId) =>
    new Promise((resolve, reject) => {
        const id = ++seq;
        pending.set(id, { resolve, reject });
        socket.send(JSON.stringify({ id, method, params, sessionId }));
    });
const { targetInfos } = await send('Target.getTargets');
const page = targetInfos.find(info => info.type === 'page');
const { sessionId } = await send('Target.attachToTarget', { targetId: page.targetId, flatten: true });
await send('Page.enable', {}, sessionId);
const loaded = new Promise(resolve => socket.addEventListener('message', function onMessage({ data }) {
    const message = JSON.parse(data);
    if (message.method === 'Page.loadEventFired' && message.sessionId === sessionId) { socket.removeEventListener('message', onMessage); resolve(); }
}));
await send('Page.navigate', { url: `http://localhost:${site.address().port}/` }, sessionId);
await loaded;
const probe = `(async () => {
  const out = {};
  const webcodecs = async (codec) => {
    const decode = typeof VideoDecoder === 'undefined' ? 'no VideoDecoder' : (await VideoDecoder.isConfigSupported({ codec, codedWidth: 800, codedHeight: 600 })).supported;
    const encode = typeof VideoEncoder === 'undefined' ? 'no VideoEncoder' : (await VideoEncoder.isConfigSupported({ codec, width: 800, height: 600 })).supported;
    return { decode, encode };
  };
  out.h264Baseline = await webcodecs('avc1.42001f');
  out.h264High = await webcodecs('avc1.640028');
  out.vp8 = await webcodecs('vp8');
  out.vp9 = await webcodecs('vp09.00.10.08');
  out.mseMp4H264 = typeof MediaSource !== 'undefined' && MediaSource.isTypeSupported('video/mp4; codecs="avc1.42E01E"');
  out.mseWebmVp8 = typeof MediaSource !== 'undefined' && MediaSource.isTypeSupported('video/webm; codecs="vp8"');
  out.userAgent = navigator.userAgent;
  return out;
})()`;
const result = await send('Runtime.evaluate', { expression: probe, awaitPromise: true, returnByValue: true }, sessionId);
console.log(JSON.stringify(result.result.value));
socket.close();
browser.kill();
site.close();
await rm(profile, { recursive: true, force: true }).catch(() => {});
process.exit(0);
