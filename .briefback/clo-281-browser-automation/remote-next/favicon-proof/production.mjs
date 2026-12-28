import {loadHostedBrowserFavicon} from '/repo/apps/daemon/src/browser/hosted-favicon.ts';
import {spawn} from 'node:child_process';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import assert from 'node:assert/strict';
let png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aJ1sAAAAASUVORK5CYII=','base64');
const requests=[];
const server=createServer((req,res)=>{
const path=new URL(req.url,'http://fixture').pathname;
if(path==='/icon'||path==='/auth'){requests.push({path,cookie:!!req.headers.cookie,auth:!!req.headers.authorization});res.writeHead(path==='/auth'?401:200,{'content-type':'image/png'});res.end(png);return;}
if(path==='/redirect'){res.writeHead(302,{location:'/icon'});res.end();return;}
if(path==='/svg'){res.writeHead(200,{'content-type':'image/svg+xml'});res.end('<svg/>');return;}
if(path==='/large'){res.writeHead(200,{'content-type':'image/png','content-length':'1000000'});res.end(Buffer.alloc(1000000));return;}
if(path==='/chunks'){res.writeHead(200,{'content-type':'image/png'});res.write(Buffer.alloc(40000));res.end(Buffer.alloc(40000));return;}
if(path==='/fake'){res.writeHead(200,{'content-type':'image/png'});res.end('<svg/>');return;}
if(path==='/header'){const malformed=Buffer.from(png);malformed[12]=0;res.writeHead(200,{'content-type':'image/png'});res.end(malformed);return;}
if(path==='/huge'){const huge=Buffer.from(png);huge.writeUInt32BE(100000,16);res.writeHead(200,{'content-type':'image/png'});res.end(huge);return;}
if(path==='/slow'||path==='/delayed'){setTimeout(()=>{res.writeHead(200,{'content-type':'image/png'});res.end(png);},path==='/slow'?1500:100);return;}
res.writeHead(200,{'content-type':'text/html; charset=utf-8','set-cookie':'proof=inside; HttpOnly; SameSite=Lax'});res.end('<!doctype html><link rel="icon" href="/icon"><title>Device-only icon</title>');
});
await new Promise(r=>server.listen(0,'127.0.0.1',r));const origin=`http://127.0.0.1:${server.address().port}`;
const profile=await mkdtemp('/tmp/clo1017-icon-');
const child=spawn('/usr/bin/chromium-headless-shell',['--headless','--remote-debugging-pipe',`--user-data-dir=${profile}`,'--no-first-run','--disable-background-networking','about:blank'],{stdio:['ignore','ignore','ignore','pipe','pipe']});
let id=0,unread=Buffer.alloc(0);const pending=new Map();
child.stdio[4].on('data',bytes=>{unread=Buffer.concat([unread,bytes]);for(let i;(i=unread.indexOf(0))>=0;){const m=JSON.parse(unread.subarray(0,i));unread=unread.subarray(i+1);if(m.id){const p=pending.get(m.id);pending.delete(m.id);m.error?p.reject(new Error(m.error.message)):p.resolve(m.result);}}});
const send=(method,params={},sessionId)=>new Promise((resolve,reject)=>{const seq=++id;pending.set(seq,{resolve,reject});child.stdio[3].write(JSON.stringify({id:seq,method,params,...(sessionId&&{sessionId})})+'\0');});
const results=[];
try{
const version=await send('Browser.getVersion');const {targetInfos}=await send('Target.getTargets');const target=targetInfos.find(x=>x.type==='page');
const {sessionId}=await send('Target.attachToTarget',{targetId:target.targetId,flatten:true});const page=(method,params={})=>send(method,params,sessionId);
const seed=await page('Runtime.evaluate',{expression:"(()=>{const c=document.createElement('canvas');c.width=32;c.height=32;const x=c.getContext('2d');x.fillStyle='#d97348';x.fillRect(0,0,32,32);return c.toDataURL('image/png')})()",returnByValue:true});png=Buffer.from(seed.result.value.split(',')[1],'base64');
await page('Page.enable');await page('Page.navigate',{url:origin});await new Promise(r=>setTimeout(r,150));
const {frameTree}=await page('Page.getFrameTree');const {executionContextId}=await page('Page.createIsolatedWorld',{frameId:frameTree.frame.id,worldName:'clowdy-icon-proof',grantUniveralAccess:false});
let generation=1;
const evaluate=async path=>{
await page('Runtime.evaluate',{expression:`document.querySelector('link').href=${JSON.stringify(path||'/icon')}`});
const epoch=generation;
return loadHostedBrowserFavicon((method,params,signal)=>{
if(signal.aborted)return Promise.reject(new Error('aborted'));
return page(method,params);
},frameTree.frame.id,new AbortController().signal,()=>generation===epoch);
};
const good=await evaluate(null);assert.ok(good);assert.deepEqual(requests.at(-1),{path:'/icon',cookie:false,auth:false});
await writeFile('/evidence/production-icon.png',Buffer.from(good.split(',')[1],'base64'));
results.push({case:'public-loopback',bytes:Buffer.from(good.split(',')[1],'base64').length,credentialsOmitted:true});
for(const path of ['/header','/auth','/svg','/large','/chunks','/fake','/huge','/slow','/redirect','http://other.invalid/icon']){
const value=await evaluate(path);assert.equal(value,undefined);results.push({case:path,placeholder:true});
}
assert.deepEqual(requests.find(x=>x.path==='/auth'),{path:'/auth',cookie:false,auth:false});
const delayed=evaluate('/delayed');await new Promise(r=>setTimeout(r,20));generation++;assert.equal(await delayed,undefined);results.push({case:'device-generation',discarded:true});
const navigation=evaluate('/delayed');await new Promise(r=>setTimeout(r,20));await page('Page.navigate',{url:origin+'/next'});assert.equal(await navigation,undefined);results.push({case:'navigation',discarded:true});

console.log(JSON.stringify({version:version.product,results,noHostIconFetch:true,network:'none; icon server container loopback'},null,2));
}finally{child.kill('SIGKILL');for(const pipe of child.stdio)pipe?.destroy();server.closeAllConnections();server.close();await rm(profile,{recursive:true,force:true});}
