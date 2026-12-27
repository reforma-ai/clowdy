// CLO-1025 host Vite on port 5689; proxies /v1 to the host delay link on 5691 (not to the CLO-1017 bridge on 5391).
import { createServer } from 'vite';
const server=await createServer({configFile:process.cwd()+'/apps/desktop/vite.config.ts', server:{port:5689,strictPort:true,proxy:{'/v1':{target:'http://127.0.0.1:5691',ws:true,changeOrigin:true,configure(proxy){proxy.on('proxyReq',req=>{req.setHeader('origin','http://127.0.0.1:5691');});proxy.on('proxyReqWs',req=>{req.setHeader('origin','http://127.0.0.1:5691');});}}}}});await server.listen();console.log('clo1025 vite ready');
