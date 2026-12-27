import {test} from 'bun:test';
import {writeFileSync,readFileSync} from 'node:fs';
import {createServer,connect} from 'node:net';
import {fixture,closeFixtures} from '../../../../apps/daemon/test/backend-workspace-fixture';
import {openFolder} from '../../../../apps/daemon/test/fs-helpers';
test('disposable keyboard UI relay',async()=>{
 const f=await fixture({}, {port:5390,web:{respond:()=>undefined}});
 const {project}=openFolder(f.h);const events:any[]=[];
 const png=readFileSync('/repo/.briefback/clo-281-browser-automation/remote-next/favicon-proof/production-icon.png');
 const page=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(req){
 const path=new URL(req.url).pathname;
 if(path.startsWith('/icon')) {events.push({path,cookie:!!req.headers.get('cookie'),auth:!!req.headers.get('authorization')});
  if(path==='/icon-slow')await Bun.sleep(2500);
  return new Response(png,{status:path==='/icon-auth'?401:200,headers:{'content-type':'image/png'}});
 }
 if(path==='/report'){events.push(await req.json());return new Response('ok');}
 const icon=path==='/missing'?'/absent':path==='/slow'?'/icon-slow':path==='/auth'?'/icon-auth':'/icon';
 if(path==='/absent')return new Response('missing',{status:404});
 return new Response(`<!doctype html><meta charset="utf-8"><link rel="icon" href="/icon"><style>body{margin:0;background:#dcfce7;font:18px sans-serif}input{position:absolute;left:10%;top:10%;width:75%;height:70px;font:22px sans-serif}pre{position:absolute;left:10%;top:35%;white-space:pre-wrap}</style><input aria-label="Device text"><pre id="readout"></pre><script>const i=document.querySelector('input');function report(e){document.querySelector('pre').textContent=i.value;fetch('/report',{method:'POST',body:JSON.stringify({kind:e.type,value:i.value,trusted:e.isTrusted,path:location.pathname})});}i.addEventListener('input',report);i.addEventListener('keydown',report);document.addEventListener('click',e=>fetch('/report',{method:'POST',body:JSON.stringify({kind:'click',trusted:e.isTrusted})}));</script>`,{headers:{'content-type':'text/html; charset=utf-8'}});
 }});
 const evidence=Bun.serve({hostname:'0.0.0.0',port:5392,fetch:()=>Response.json(events)});
 const proxy=createServer(socket=>{const target=connect(5390,'127.0.0.1');socket.pipe(target).pipe(socket);socket.on('error',()=>target.destroy());target.on('error',()=>socket.destroy());});proxy.listen(5391,'0.0.0.0');
 writeFileSync('/evidence/connection.json',JSON.stringify({token:f.client.token,projectId:project.id,otherProjectId:f.h.personal.id,machineId:f.machine.id,page:page.url.href}));
 await new Promise<void>(resolve=>process.on('SIGTERM',resolve));proxy.close();page.stop(true);evidence.stop(true);await closeFixtures();
},600000);
