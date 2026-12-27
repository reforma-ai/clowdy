/** Loads pages through Desktop's Cloud browser proxy the way Chromium does, and prints how long each took. */
import { Agent, request } from 'node:http';
import { connect } from 'node:net';
import { text } from 'node:stream/consumers';

import { openCloudBrowserProxy } from '../../../apps/desktop/src/main/remote/browserCloudProxy';

const { url, token, machineId, site } = JSON.parse(await text(process.stdin));
const proxy = await openCloudBrowserProxy({ url, token, machineId }, new AbortController().signal);
const login = proxy.authenticate({
    isProxy: true,
    host: '127.0.0.1',
    port: proxy.port,
    scheme: 'basic',
    realm: 'clowdy-remote',
})!;
const authorization = `Basic ${Buffer.from(`${login.username}:${login.password}`).toString('base64')}`;
const agent = new Agent({ keepAlive: true, maxSockets: 6 });
const get = (path: string) =>
    new Promise<number>((resolve, reject) => {
        const target = new URL(path, site);
        request(
            {
                host: '127.0.0.1',
                port: proxy.port,
                path: target.href,
                headers: { host: target.host, 'proxy-authorization': authorization },
                agent,
            },
            response => {
                let bytes = 0;
                response.on('data', chunk => (bytes += chunk.length));
                response.on('end', () => (response.statusCode === 200 ? resolve(bytes) : reject(response.statusCode)));
                response.on('error', reject);
            }
        )
            .on('error', reject)
            .end();
    });
/** Until the first byte of an answer behind CONNECT, which is where TLS would start. */
const tunnel = () =>
    new Promise<void>((resolve, reject) => {
        const { host } = new URL(site);
        const socket = connect(proxy.port, '127.0.0.1');
        socket.on('error', reject);
        socket.write(`CONNECT ${host} HTTP/1.1\r\nHost: ${host}\r\nProxy-Authorization: ${authorization}\r\n\r\n`);
        socket.once('data', () => {
            socket.write(`GET / HTTP/1.1\r\nHost: ${host}\r\n\r\n`);
            socket.once('data', () => {
                socket.destroy();
                resolve();
            });
        });
    });
async function time(work: () => Promise<unknown>) {
    const started = performance.now();
    await work();
    return Math.round(performance.now() - started);
}
const report: Record<string, number> = {};
report.firstRequestMs = await time(() => get('/'));
report.connectMs = await time(tunnel);
report.page150ModulesMs = await time(() => Promise.all(Array.from({ length: 150 }, (_, i) => get(`/${i}.js`))));
report.download16MbMs = await time(() => get('/large'));
const busy = get('/large');
await new Promise(resolve => setTimeout(resolve, 500));
report.requestDuringDownloadMs = await time(() => get('/'));
await busy;
console.log(JSON.stringify(report));
process.exit(0);
