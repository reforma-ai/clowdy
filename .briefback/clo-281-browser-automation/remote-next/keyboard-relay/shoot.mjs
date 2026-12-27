const base=process.cwd(),folder=base+'/.briefback/clo-281-browser-automation/remote-next/keyboard-relay';
const mode=process.argv[2]||'typing';
const run=`(async()=>{
const v=window.__real;const wait=ms=>new Promise(r=>setTimeout(r,ms));
const until=async(fn,label)=>{for(let i=0;i<160;i++){if(fn())return;await wait(50);}throw Error(label+': '+v.element.textContent)};
const img=()=>v.element.querySelector('img[src^="blob:"]');const address=()=>v.element.querySelector('input');
const open=async()=>{const i=address();i.focus();Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(i,v.page);i.dispatchEvent(new Event('input',{bubbles:true}));await wait(50);i.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}));await until(()=>img()&&v.records.filter(r=>r.frame).at(-1)?.crop.width===650,'sized frame');await wait(150);};
await open();const i=img(),r=i.getBoundingClientRect();i.dispatchEvent(new MouseEvent('click',{bubbles:true,button:0,clientX:r.left+r.width*0.4,clientY:r.top+r.height*0.16}));await wait(200);
const surface=()=>v.element.querySelector('[data-hosted-page-input]');
const text=(data,inputType='insertText')=>{surface().value=data;surface().dispatchEvent(new InputEvent('input',{bubbles:true,cancelable:true,inputType,data}));};
const key=(key)=>surface().dispatchEvent(new KeyboardEvent('keydown',{key,bubbles:true,cancelable:true}));
text('Hello ');text('世');text('界');text('🙂');key('Backspace');text('!');
await wait(700);
if(${JSON.stringify(mode)}==='typing'){
 const s=surface();s.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true,data:''}));text('未確定','insertCompositionText');s.dispatchEvent(new CompositionEvent('compositionend',{bubbles:true,data:'日本語'}));
 text(' paste','insertFromPaste');
 await wait(1000);
 const before=v.records.filter(r=>r.control==='type'||r.control==='key').length;address().focus();address().dispatchEvent(new InputEvent('beforeinput',{bubbles:true,cancelable:true,data:'local',inputType:'insertText'}));address().dispatchEvent(new KeyboardEvent('keydown',{key:'Backspace',bubbles:true,cancelable:true}));await wait(100);if(v.records.filter(r=>r.control==='type'||r.control==='key').length!==before)throw Error('address input escaped');
}
if(${JSON.stringify(mode)}==='switch'){
const old=surface(),before=v.records.filter(r=>r.control==='type'||r.control==='key').length;
v.switch();await wait(300);if(img())throw Error('old frame in other project');
old.value='stale';old.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertText',data:'stale'}));old.dispatchEvent(new KeyboardEvent('keydown',{key:'Backspace',bubbles:true,cancelable:true}));
v.return();await until(()=>img(),'return image');await wait(500);
if(v.records.filter(r=>r.control==='type'||r.control==='key').length!==before)throw Error('input replayed on scope return');
const input=surface();v.invalidate();await wait(100);input.value='afterdisconnect';input.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertText',data:'afterdisconnect'}));await wait(150);
if(v.records.filter(r=>r.control==='type'||r.control==='key').length!==before)throw Error('input after disconnect');
}
if(${JSON.stringify(mode)}==='absent'&&v.records.some(r=>r.control==='type'||r.control==='key'))throw Error('keys sent without marker');
return {mode:${JSON.stringify(mode)},focusedTag:document.activeElement.tagName,records:v.records,surface:surface()?.outerHTML};
})()`;
const proc=Bun.spawn(['bun','scripts/screenshot.ts','--url','http://127.0.0.1:5389/?fixtures=static'+(mode==='absent'?'&absent=1':''),'--out',folder+'/'+mode+'.png','--width','650','--height','680','--eval',`import('/@fs${folder}/fixture.tsx').then(()=>true)`,'--eval','new Promise(r=>setTimeout(r,300))','--eval',run,'--delay','200'],{cwd:base+'/apps/desktop',stdout:'inherit',stderr:'inherit'});process.exit(await proc.exited);
