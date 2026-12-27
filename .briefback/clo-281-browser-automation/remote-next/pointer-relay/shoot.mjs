const base=process.cwd(),folder=base+'/.briefback/clo-281-browser-automation/remote-next/pointer-relay';
const mode=process.argv[2]||'basic',width=Number(process.argv[3]||650);
const run=`(async()=>{
const v=window.__real,wait=ms=>new Promise(r=>setTimeout(r,ms));
const until=async(fn,label)=>{for(let i=0;i<240;i++){if(await fn())return;await wait(50);}throw Error(label+': '+v.element.textContent)};
const img=()=>v.element.querySelector('img[src^="blob:"]');const address=()=>v.element.querySelector('input');
const open=async(path='')=>{const i=address();i.focus();Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(i,v.page+path);i.dispatchEvent(new Event('input',{bubbles:true}));await wait(50);i.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}));await until(()=>img()&&v.records.filter(r=>r.frame).at(-1)?.crop.width===${width},'sized frame');await wait(400);};
let offset=0;const evidence=async()=>(await(await fetch('/evidence')).json()).slice(offset);offset=(await evidence()).length;
const point=(x,y)=>{const r=img().getBoundingClientRect(),f=v.records.filter(r=>r.frame).at(-1);return{clientX:r.left+x/f.crop.width*r.width,clientY:r.top+y/f.crop.height*r.height}};
const event=(type,x,y,button=0,buttons=0,detail=1)=>img().dispatchEvent(new PointerEvent(type,{bubbles:true,cancelable:true,pointerId:1,pointerType:'mouse',isPrimary:true,button,buttons,detail,...point(x,y)}));
const gesture=async(points,button=0,detail=1)=>{event('pointerdown',...points[0],button,button===2?2:1,detail);for(const p of points.slice(1)){await wait(80);event('pointermove',...p,-1,button===2?2:1,detail);}await wait(80);event('pointerup',...points.at(-1),button,0,detail);await wait(700);};
await open();
if(${JSON.stringify(mode)}==='basic'||${JSON.stringify(mode)}==='delayed'){
 if(${JSON.stringify(mode)}==='basic'){await gesture([[22,250],[80,250],[160,250]]);
 await until(async()=> (await evidence()).some(e=>e.kind==='up'&&e.selection.includes('Select')),'selection '+JSON.stringify(v.records));}
 await gesture([[60,50],[90,50],[150,50],[250,50],[340,50],[350,50],[350,50]]);
 await until(async()=> (await evidence()).some(e=>e.kind==='drop'&&e.drop),'native drop');
 await gesture([[60,170],[150,170],[250,170],[370,170]]);
 await until(async()=> (await evidence()).some(e=>e.kind==='slider-up'&&e.slider>=340&&!e.active),'slider');
 event('pointermove',60,320,-1,0);await until(async()=> (await evidence()).some(e=>e.kind==='hover'),'hover');
 await gesture([[60,320]],2);event('pointerdown',60,320,0,1);event('pointerup',60,320,0,0);await wait(150);event('pointerdown',60,320,0,1);event('pointerup',60,320,0,0);await wait(700);await until(async()=> (await evidence()).some(e=>e.kind==='double'),'double click');
 img().dispatchEvent(new WheelEvent('wheel',{bubbles:true,cancelable:true,deltaX:120,deltaY:160,...point(520,220)}));
 await until(async()=> (await evidence()).some(e=>e.scrollX>0&&e.scrollY>0),'wheel axes');
}
if(${JSON.stringify(mode)}==='keyboard'){
 await gesture([[90,410]]);const input=v.element.querySelector('[data-hosted-page-input]');
 if(document.activeElement!==input)throw Error('page keyboard not focused');
 input.dispatchEvent(new KeyboardEvent('keydown',{key:'End',bubbles:true,cancelable:true}));
 Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(input,'XYZ');
 input.dispatchEvent(new InputEvent('input',{bubbles:true,data:'XYZ',inputType:'insertText'}));
 input.dispatchEvent(new KeyboardEvent('keydown',{key:'Backspace',bubbles:true,cancelable:true}));
 await until(()=>v.records.some(r=>r.control==='type'&&r.text==='XYZ'),'typing after pointer');await wait(1200);
 await gesture([[50,170],[240,170]]);
}
if(${JSON.stringify(mode)}==='hide'){
 event('pointerdown',50,170,0,1);event('pointermove',180,170,-1,1);await wait(400);v.hide();await wait(900);
 await until(async()=> (await evidence()).some(e=>e.kind==='slider-up'&&!e.active),'device release on hide');
 v.show();await until(()=>img(),'reattach');await wait(700);await gesture([[50,170],[220,170]]);
 if(v.records.filter(r=>r.action==='open').length!==1)throw Error('tab recreated');
}
if(${JSON.stringify(mode)}==='switch'){
 event('pointerdown',50,170,0,1);event('pointermove',180,170,-1,1);await wait(400);v.switch();await wait(900);
 await until(async()=> (await evidence()).some(e=>e.kind==='slider-up'&&!e.active),'release on switch');
 if(img())throw Error('old image in new scope');v.return();await until(()=>img(),'return');await wait(700);await gesture([[50,170],[240,170]]);
 if(v.records.filter(r=>r.action==='open').length!==1)throw Error('switch recreated tab');
}
if(${JSON.stringify(mode)}==='resize'){
 event('pointerdown',50,170,0,1);event('pointermove',180,170,-1,1);await wait(400);
 v.element.style.width='500px';
 await until(()=>v.records.filter(r=>r.frame).at(-1)?.crop.width===500,'resized frame');await wait(700);
 await until(async()=> (await evidence()).some(e=>e.kind==='slider-up'&&!e.active),'device release on resize');
 await gesture([[50,170],[240,170]]);
 if(v.records.filter(r=>r.action==='open').length!==1)throw Error('resize recreated tab');
}
if(${JSON.stringify(mode)}==='navigation'){
 event('pointerdown',50,170,0,1);event('pointermove',180,170,-1,1);await wait(400);await open('replacement');
 await wait(500);const after=(await evidence()).filter(e=>e.doc==='/replacement');
 if(after.some(e=>e.kind==='up'||e.kind==='slider-up'))throw Error('stale release reached replacement');
 await gesture([[50,170],[240,170]]);
}
if(${JSON.stringify(mode)}==='absent'){
 img().dispatchEvent(new MouseEvent('click',{bubbles:true,...point(60,320)}));await wait(400);
 if(v.records.some(r=>r.control==='pointer'||r.control==='wheel'))throw Error('rich input without marker');
 if(!v.records.some(r=>r.control==='click'))throw Error('legacy click unavailable');
}
const seen=await evidence();return{mode:${JSON.stringify(mode)},records:v.records,events:seen};
})()`;
const proc=Bun.spawn(['bun','scripts/screenshot.ts','--url','http://127.0.0.1:5439/?fixtures=static'+(mode==='absent'?'&absent=1':''),'--out',folder+'/'+mode+'-'+width+'.png','--width',String(width),'--height','680','--eval',`import('/@fs${folder}/fixture.tsx').then(()=>true)`,'--eval','new Promise(r=>setTimeout(r,300))','--eval',run,'--delay','200'],{cwd:base+'/apps/desktop',stdout:'pipe',stderr:'inherit'});const output=await new Response(proc.stdout).text();const code=await proc.exited;process.stdout.write(output);try{const row=output.split('\n').findLast(line=>line.startsWith('[eval] {'));const result=JSON.parse(row.slice(7));const info=await Bun.file(folder+'/connection.json').json();const sessionId=result.records.find(r=>r.action==='open').sessionId;await fetch('http://127.0.0.1:5441/v1/machines/'+info.machineId+'/daemon/v1/projects/'+info.projectId+'/browser-preview?stream=1',{method:'POST',headers:{authorization:'Bearer '+info.token,'x-clowdy-backend-protocol':'1','content-type':'application/json'},body:JSON.stringify({action:'close',sessionId})});}catch{}process.exit(code);
