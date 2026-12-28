// CLO-1025 disposable relay fixture: backend fixture + enrolled worker, sandboxed Chromium, and an indicator page.
// Runs inside the own container. The host reaches it through the host delay link (link.mjs) and the Vite proxy.
import {test} from 'bun:test';
import {writeFileSync} from 'node:fs';
import {createServer,connect} from 'node:net';
import {fixture,closeFixtures} from '../../../../apps/daemon/test/backend-workspace-fixture';
import {openFolder} from '../../../../apps/daemon/test/fs-helpers';

// Red square at 5%/5% of the viewport; each click toggles it to blue and back, so the host sees one state change per click.
const PAGE = `<!doctype html><meta charset="utf-8"><style>html,body{margin:0;height:100%;background:#fff;font:18px sans-serif}#ind{position:absolute;left:5%;top:5%;width:10%;height:10%;background:#d00}#readout{position:absolute;left:20%;top:5%}#text{position:absolute;left:5%;top:20%;width:90%}</style><div id="ind"></div><p id="readout">clicks 0</p><div id="text"><p>Fixed sample line 1 for the CLO-1025 frame size: the quick brown fox jumps over the lazy dog, 0123456789.</p><p>Fixed sample line 2 for the CLO-1025 frame size: the quick brown fox jumps over the lazy dog, 0123456789.</p><p>Fixed sample line 3 for the CLO-1025 frame size: the quick brown fox jumps over the lazy dog, 0123456789.</p><p>Fixed sample line 4 for the CLO-1025 frame size: the quick brown fox jumps over the lazy dog, 0123456789.</p><p>Fixed sample line 5 for the CLO-1025 frame size: the quick brown fox jumps over the lazy dog, 0123456789.</p><p>Fixed sample line 6 for the CLO-1025 frame size: the quick brown fox jumps over the lazy dog, 0123456789.</p><p>Fixed sample line 7 for the CLO-1025 frame size: the quick brown fox jumps over the lazy dog, 0123456789.</p><p>Fixed sample line 8 for the CLO-1025 frame size: the quick brown fox jumps over the lazy dog, 0123456789.</p><p>Fixed sample line 9 for the CLO-1025 frame size: the quick brown fox jumps over the lazy dog, 0123456789.</p><p>Fixed sample line 10 for the CLO-1025 frame size: the quick brown fox jumps over the lazy dog, 0123456789.</p><p>Fixed sample line 11 for the CLO-1025 frame size: the quick brown fox jumps over the lazy dog, 0123456789.</p><p>Fixed sample line 12 for the CLO-1025 frame size: the quick brown fox jumps over the lazy dog, 0123456789.</p><p>Fixed sample line 13 for the CLO-1025 frame size: the quick brown fox jumps over the lazy dog, 0123456789.</p><p>Fixed sample line 14 for the CLO-1025 frame size: the quick brown fox jumps over the lazy dog, 0123456789.</p><p>Fixed sample line 15 for the CLO-1025 frame size: the quick brown fox jumps over the lazy dog, 0123456789.</p><p>Fixed sample line 16 for the CLO-1025 frame size: the quick brown fox jumps over the lazy dog, 0123456789.</p><p>Fixed sample line 17 for the CLO-1025 frame size: the quick brown fox jumps over the lazy dog, 0123456789.</p><p>Fixed sample line 18 for the CLO-1025 frame size: the quick brown fox jumps over the lazy dog, 0123456789.</p><p>Fixed sample line 19 for the CLO-1025 frame size: the quick brown fox jumps over the lazy dog, 0123456789.</p><p>Fixed sample line 20 for the CLO-1025 frame size: the quick brown fox jumps over the lazy dog, 0123456789.</p><p>Fixed sample line 21 for the CLO-1025 frame size: the quick brown fox jumps over the lazy dog, 0123456789.</p><p>Fixed sample line 22 for the CLO-1025 frame size: the quick brown fox jumps over the lazy dog, 0123456789.</p><p>Fixed sample line 23 for the CLO-1025 frame size: the quick brown fox jumps over the lazy dog, 0123456789.</p><p>Fixed sample line 24 for the CLO-1025 frame size: the quick brown fox jumps over the lazy dog, 0123456789.</p><p>Fixed sample line 25 for the CLO-1025 frame size: the quick brown fox jumps over the lazy dog, 0123456789.</p></div><script>let n=0;document.addEventListener('click',e=>{n++;const x=e.clientX/innerWidth,y=e.clientY/innerHeight;document.getElementById('ind').style.background=n%2?'#0040ff':'#d00';document.getElementById('readout').textContent='clicks '+n;fetch('/report',{method:'POST',body:JSON.stringify({n,trusted:e.isTrusted,x:Math.round(x*1000)/1000,y:Math.round(y*1000)/1000,target:e.target.id||e.target.tagName,iw:innerWidth,ih:innerHeight,at:Date.now()})});});</script>`;

test('disposable performance relay',async()=>{
 const f=await fixture({}, {port:5390,web:{respond:()=>undefined}});
 const {project}=openFolder(f.h);
 const events:unknown[]=[];
 const page=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(req){
  const path=new URL(req.url).pathname;
  if(path==='/report'){events.push(await req.json());return new Response('ok');}
  return new Response(PAGE,{headers:{'content-type':'text/html; charset=utf-8'}});
 }});
 const evidence=Bun.serve({hostname:'0.0.0.0',port:5392,fetch:()=>Response.json(events)});
 const proxy=createServer(socket=>{const target=connect(5390,'127.0.0.1');socket.pipe(target).pipe(socket);socket.on('error',()=>target.destroy());target.on('error',()=>socket.destroy());});
 proxy.listen(5391,'0.0.0.0');
 writeFileSync('/evidence/connection.json',JSON.stringify({token:f.client.token,projectId:project.id,otherProjectId:f.h.personal.id,machineId:f.machine.id,page:page.url.href}));
 await new Promise<void>(resolve=>process.on('SIGTERM',resolve));
 proxy.close();page.stop(true);evidence.stop(true);await closeFixtures();
},600000);
