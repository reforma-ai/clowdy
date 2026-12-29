import { createServer } from 'vite';
import { readFileSync, writeFileSync } from 'node:fs';
const origin = 'http://127.0.0.1:5891';
const server = await createServer({
    plugins:[{name:'clo1028-ephemeral-connection',configureServer(server){server.middlewares.use('/__clo1028/control',(req,res)=>{let body='';req.on('data',chunk=>body+=chunk);req.on('end',()=>{writeFileSync('/tmp/clo1028-visual-evidence/control.json',body);res.end('ok');});});server.middlewares.use('/__clo1028/connection',(_request,response)=>{response.setHeader('content-type','application/json');response.end(readFileSync(process.env.CLO1028_CONNECTION));});}}],
    configFile: `${process.cwd()}/apps/desktop/vite.config.ts`,
    server: { port: 5889, strictPort: true, proxy: { '/v1': {
        target: origin, ws: true, changeOrigin: true,
        configure(proxy) {
            proxy.on('proxyReq', req => req.setHeader('origin', origin));
            proxy.on('proxyReqWs', req => req.setHeader('origin', origin));
        },
    } } },
});
await server.listen();
console.log('CLO-1028 disposable Vite ready');
