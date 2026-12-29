import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const vite = createRequire(`${process.cwd()}/package.json`).resolve('vite/package.json');
const { createServer } = await import(pathToFileURL(path.join(path.dirname(vite), 'dist/node/index.js')).href);
const directory = process.env.CLOWDY_TABS_CHECK_DIR;
const { backendUrl } = JSON.parse(readFileSync(`${directory}/connection.json`, 'utf8'));
const asBackend = proxy => {
    proxy.on('proxyReq', request => request.setHeader('origin', backendUrl));
    proxy.on('proxyReqWs', request => request.setHeader('origin', backendUrl));
};
const server = await createServer({
    configFile: `${process.cwd()}/vite.config.ts`,
    server: {
        host: '127.0.0.1',
        port: 0,
        strictPort: false,
        hmr: false,
        watch: null,
        proxy: { '/v1': { target: backendUrl, ws: true, changeOrigin: true, configure: asBackend } },
    },
});
await server.listen();
writeFileSync(`${directory}/vite.json`, JSON.stringify({ url: `http://127.0.0.1:${server.httpServer.address().port}` }));
