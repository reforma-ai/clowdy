import {spawn} from 'node:child_process';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import assert from 'node:assert/strict';
let png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aJ1sAAAAASUVORK5CYII=','base64');
const requests=[];
const server=createServer((req,res)=>{
const path=new URL(req.url,'http://fixture').pathname;
if(path==='/icon'){requests.push(req.headers.cookie==='proof=inside');res.writeHead(requests.at(-1)?200:403,{'content-type':'image/png'});res.end(png);return;}
if(path==='/svg'){res.writeHead(200,{'content-type':'image/svg+xml'});res.end('<svg/>');return;}
if(path==='/large'){res.writeHead(200,{'content-type':'image/png','content-length':'1000000'});res.end(Buffer.alloc(1000000));return;}
if(path==='/chunks'){res.writeHead(200,{'content-type':'image/png'});res.write(Buffer.alloc(40000));res.end(Buffer.alloc(40000));return;}
if(path==='/fake'){res.writeHead(200,{'content-type':'image/png'});res.end('<svg/>');return;}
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
async function retrieve(path){
const candidate=path?new URL(path,location.href):new URL(document.querySelector('link[rel~="icon"]')?.getAttribute('href')||'/favicon.ico',document.baseURI);
if(candidate.origin!==location.origin||!/^https?:$/.test(candidate.protocol)||candidate.username||candidate.password)return {status:'unsupported-origin'};
const abort=new AbortController();const timer=setTimeout(()=>abort.abort(),400);
try{
const response=await fetch(candidate,{credentials:'same-origin',redirect:'error',signal:abort.signal,cache:'no-store'});
if(!response.ok)return {status:'http'};
if(response.headers.get('content-type')?.split(';')[0]!=='image/png')return {status:'type'};
if(Number(response.headers.get('content-length'))>65536)return {status:'size'};
const reader=response.body.getReader();const chunks=[];let size=0;
for(;;){const {done,value}=await reader.read();if(done)break;size+=value.length;if(size>65536){await reader.cancel();return {status:'size'};}chunks.push(value);}
const bytes=new Uint8Array(size);let offset=0;for(const part of chunks){bytes.set(part,offset);offset+=part.length;}
if(size<24||![137,80,78,71,13,10,26,10].every((v,i)=>bytes[i]===v))return {status:'signature'};
const view=new DataView(bytes.buffer);const width=view.getUint32(16),height=view.getUint32(20);if(!width||!height||width>256||height>256)return {status:'dimensions'};
const bitmap=await createImageBitmap(new Blob([bytes],{type:'image/png'}));if(bitmap.width!==width||bitmap.height!==height){bitmap.close();return {status:'decoded-dimensions'};}const canvas=document.createElement('canvas');canvas.width=32;canvas.height=32;canvas.getContext('2d').drawImage(bitmap,0,0,32,32);bitmap.close();
const src=canvas.toDataURL('image/png');if(src.length>8192)return {status:'output-size'};return {status:'ok',src,inputBytes:size};
}catch(error){return {status:'failed', reason:error.name};}finally{clearTimeout(timer);abort.abort();}
}
const evaluate=async path=>{const result=await page('Runtime.evaluate',{expression:`(${retrieve.toString()})(${JSON.stringify(path)})`,contextId:executionContextId,awaitPromise:true,returnByValue:true,timeout:1000});if(result.exceptionDetails)throw new Error('isolated evaluation failed');return result.result.value;};
const good=await evaluate(null);if(good.status!=='ok')console.log(good);assert.equal(good.status,'ok');assert.equal(requests.at(-1),true);await writeFile('/evidence/icon.png',Buffer.from(good.src.split(',')[1],'base64'));results.push({case:'profile-cookie-loopback',status:good.status,inputBytes:good.inputBytes,outputBytes:Buffer.from(good.src.split(',')[1],'base64').length});
for(const [path,expected] of [['/svg','type'],['/large','size'],['/chunks','size'],['/fake','signature'],['/huge','dimensions'],['/slow','failed'],['http://other.invalid/icon','unsupported-origin']]){const start=Date.now();const value=await evaluate(path);assert.equal(value.status,expected);results.push({case:path,status:value.status,ms:Date.now()-start});}
let generation=1;const before=generation;const delayed=evaluate('/delayed');generation++;const late=await delayed;assert.equal(late.status,'ok');results.push({case:'device-change',resultDiscarded:generation!==before});
const navigation=evaluate('/delayed').then(value=>({value}),()=>({destroyed:true}));await page('Page.navigate',{url:origin+'/next'});const previous=await navigation;results.push({case:'navigation',contextDestroyed:!!previous.destroyed,resultDiscarded:true});
console.log(JSON.stringify({version:version.product,results,noHostIconFetch:true,network:'none; icon server container loopback'},null,2));
}finally{child.kill('SIGKILL');for(const pipe of child.stdio)pipe?.destroy();server.closeAllConnections();server.close();await rm(profile,{recursive:true,force:true});}
