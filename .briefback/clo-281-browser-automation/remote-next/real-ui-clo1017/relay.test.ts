import { test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { createServer, connect } from 'node:net';
import { fixture, closeFixtures } from '../../../../apps/daemon/test/backend-workspace-fixture';
import { openFolder } from '../../../../apps/daemon/test/fs-helpers';
test('disposable UI relay fixture', async () => {
 const f = await fixture({}, {port:5390, web:{respond:()=>undefined}});
 const {project} = openFolder(f.h);
 const events: unknown[] = [];
 const page = Bun.serve({hostname:'127.0.0.1',port:0,async fetch(req) {
  const path=new URL(req.url).pathname;
  if(path==='/report'){events.push(await req.json());return new Response('ok');}
  if(path==='/state')return Response.json(events);
  return new Response(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{font:20px sans-serif;background:#dcfce7;margin:0}button{position:fixed;inset:0;width:100%;height:100%;font:inherit;background:transparent;border:0}</style><button>Auto viewport <span id="size"></span></button><script>function report(kind,e){const info={kind,width:innerWidth,height:innerHeight,dpr:devicePixelRatio,x:e?.clientX,y:e?.clientY,trusted:e?.isTrusted};document.querySelector('#size').textContent=innerWidth+' × '+innerHeight;fetch('/report',{method:'POST',body:JSON.stringify(info)});}addEventListener('resize',()=>report('resize'));document.addEventListener('click',e=>report('click',e));report('ready');</script>`,{headers:{'content-type':'text/html'}});
 }});
 const evidence = Bun.serve({hostname:'0.0.0.0',port:5392,fetch:()=>Response.json(events)});
 const proxy = createServer(socket=>{const target=connect(5390,'127.0.0.1');socket.pipe(target).pipe(socket);socket.on('error',()=>target.destroy());target.on('error',()=>socket.destroy());});
 proxy.listen(5391,'0.0.0.0');
 writeFileSync('/evidence/connection.json',JSON.stringify({token:f.client.token,projectId:project.id,otherProjectId:f.h.personal.id,machineId:f.machine.id,page:page.url.href}));
 await new Promise<void>(resolve=>process.on('SIGTERM',resolve));
 proxy.close();page.stop(true);evidence.stop(true);await closeFixtures();
},600000);
