import { createServer } from 'vite';

const target = 'http://127.0.0.1:5691';
const origin = request => request.setHeader('origin', target);
const server = await createServer({
    configFile: `${process.cwd()}/apps/desktop/vite.config.ts`,
    server: {
        port: 5689,
        strictPort: true,
        proxy: {
            '/v1': {
                target,
                ws: true,
                changeOrigin: true,
                configure: proxy => proxy.on('proxyReq', origin).on('proxyReqWs', origin),
            },
        },
    },
});
await server.listen();
console.log('ready');
