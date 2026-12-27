import {test} from 'bun:test';
import {writeFileSync} from 'node:fs';
import {createServer,connect} from 'node:net';
import {fixture,closeFixtures} from '../../../../apps/daemon/test/backend-workspace-fixture';
import {openFolder} from '../../../../apps/daemon/test/fs-helpers';
test('disposable pointer UI relay',async()=>{
 const f=await fixture({}, {port:5440,web:{respond:()=>undefined}});
 const {project}=openFolder(f.h);const events:any[]=[];
 const page=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(req){
 const path=new URL(req.url).pathname;
 if(path==='/report'){events.push(await req.json());return new Response('ok');}
 return new Response(`<!doctype html><meta charset="utf-8"><style>body{margin:0;font:16px sans-serif;background:#f8f7f5}#drag{position:absolute;left:20px;top:20px;width:100px;height:70px;background:coral}#drop{position:absolute;left:300px;top:20px;width:150px;height:100px;background:lightgreen}#slider{position:absolute;left:20px;top:150px;width:400px;height:50px;background:lightblue;touch-action:none;user-select:none}#text{position:absolute;left:20px;top:240px}#hover{position:absolute;left:20px;top:300px;width:160px;height:60px;background:#bbb}#hover:hover{background:yellow}#wheel{position:absolute;left:450px;top:150px;width:180px;height:180px;overflow:scroll}#inner{width:1000px;height:1000px}#value{position:absolute;top:400px;left:20px}</style><div id="drag" draggable="true">Drag me</div><div id="drop">Drop here</div><div id="slider">Slider</div><div id="text">Select this text with mouse</div><div id="hover">Hover me</div><div id="wheel"><div id="inner">Scroll axes</div></div><input id="value" value="preserved"><script>
 const state={doc:location.pathname,drop:false,slider:0,active:false,selection:'',hover:false,context:0,double:0,click:0,up:0,scrollX:0,scrollY:0};
 const report=(kind,e)=>fetch('/report',{method:'POST',body:JSON.stringify({...state,kind,x:e?.clientX,y:e?.clientY,target:e?.target?.id,trusted:e?.isTrusted,at:performance.now()})});
 drag.ondragstart=e=>e.dataTransfer.setData('text/plain','card');drop.ondragover=e=>e.preventDefault();drop.ondrop=e=>{e.preventDefault();state.drop=e.dataTransfer.getData('text/plain')==='card';drop.textContent='Dropped';report('drop',e)};
 slider.onpointerdown=e=>{state.active=true;slider.setPointerCapture(e.pointerId);report('down',e)};slider.onpointermove=e=>{if(state.active){state.slider=e.clientX-20;slider.textContent='Slider '+state.slider;report('move',e)}};slider.onpointerup=e=>{state.active=false;report('slider-up',e)};
 document.onpointerdown=e=>report('document-down',e);document.onpointermove=e=>{if(e.buttons)report('document-move',e)};document.onpointerup=e=>{state.up++;state.selection=getSelection().toString();report('up',e)};document.onclick=e=>{state.click++;report('click',e)};document.oncontextmenu=e=>{e.preventDefault();state.context++;report('context',e)};document.ondblclick=e=>{state.double++;report('double',e)};
 hover.onpointerenter=e=>{state.hover=true;report('hover',e)};wheel.onscroll=e=>{state.scrollX=wheel.scrollLeft;state.scrollY=wheel.scrollTop;report('wheel',e)};
 report('loaded');
 </script>`,{headers:{'content-type':'text/html; charset=utf-8'}});
 }});
 const evidence=Bun.serve({hostname:'0.0.0.0',port:5442,fetch:()=>Response.json(events)});
 const proxy=createServer(socket=>{const target=connect(5440,'127.0.0.1');const delay=Number(process.env.CLO_POINTER_DELAY||0); if(!delay){socket.pipe(target).pipe(socket);}else{const forward=(from,to)=>from.on('data',chunk=>{from.pause();setTimeout(()=>{to.write(chunk);from.resume();},delay)});forward(socket,target);forward(target,socket);}socket.on('error',()=>target.destroy());target.on('error',()=>socket.destroy());});proxy.listen(5441,'0.0.0.0');
 writeFileSync('/evidence/connection.json',JSON.stringify({token:f.client.token,projectId:project.id,otherProjectId:f.h.personal.id,machineId:f.machine.id,page:page.url.href}));
 await new Promise<void>(resolve=>process.on('SIGTERM',resolve));proxy.close();page.stop(true);evidence.stop(true);await closeFixtures();
},600000);
