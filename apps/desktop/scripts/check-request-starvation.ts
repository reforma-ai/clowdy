import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Runs a disposable Electron profile and HTTP fixture, never the installed app or daemon.
const temporary = await mkdtemp(join(tmpdir(), 'clowdy-starvation-'));
const source = await Bun.file(new URL('../../../packages/app/src/daemon/requestScheduler.ts', import.meta.url)).text();
const scheduler = new Bun.Transpiler({ loader: 'ts' }).transformSync(source).replace('export function', 'function');
const electron = (await import('electron')).default as unknown as string;
const script = `
const { app, BrowserWindow } = require('electron');
const { createServer } = require('node:http');
app.setPath('userData', ${JSON.stringify(join(temporary, 'profile'))});
app.whenReady().then(async () => {
 const server = createServer((req,res) => {
   res.setHeader('access-control-allow-origin','*');
   res.setHeader('access-control-allow-headers','*');
   if(req.method === 'OPTIONS') return res.end();
   if(req.url === '/events') { res.writeHead(200, {'content-type':'text/event-stream'}); res.write(': connected\\n\\n'); return; }
   if(req.url.includes('/git/')) { res.writeHead(200); res.write('['); setTimeout(()=>res.end(']'),1500); }
   else res.end('{}');
 });
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const base = 'http://127.0.0.1:'+server.address().port;
 const window = new BrowserWindow({show:false,webPreferences:{partition:'starvation-isolated'}});
 await window.loadURL(base);
 const results = await window.webContents.executeJavaScript(${JSON.stringify(scheduler)} + \`
 (async () => {
   const results = {};
   for (const mode of ['baseline','candidate']) {
     const request = mode === 'candidate' ? scheduleMetadataReads(fetch.bind(window)) : fetch.bind(window);
     const feed = await request('${'${base}'}/events', {headers:{accept:'text/event-stream'}});
     const background = Array.from({length:8},(_,i)=>request('${'${base}'}/git/status?i='+i).then(r=>r.text()));
     await new Promise(r=>setTimeout(r,100));
     const start = performance.now();
     await Promise.all(['/v1/chats/c/items','/v1/commands','/health'].map(path=>request('${'${base}'}'+path, path.includes('commands') ? {method:'POST'} : {}).then(r=>r.text())));
     results[mode] = Math.round(performance.now()-start);
     await Promise.all(background);
     await feed.body.cancel();
   }
   return results;
 })()\`);
 console.log(JSON.stringify(results));
 window.destroy(); server.closeAllConnections(); server.close();
 app.exit(results.baseline >= 1000 && results.candidate < 500 ? 0 : 1);
}).catch(error=>{console.error(error);app.exit(1)});
`;
try {
    const path = join(temporary, 'probe.cjs');
    await writeFile(path, script);
    const child = Bun.spawn([electron, path], { stdout: 'inherit', stderr: 'inherit' });
    process.exitCode = await child.exited;
} finally {
    await rm(temporary, { recursive: true, force: true });
}
