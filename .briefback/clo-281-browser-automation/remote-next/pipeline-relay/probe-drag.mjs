export async function probeDrag(){
 const v=window.__real,wait=ms=>new Promise(r=>setTimeout(r,ms));const image=()=>v.element.querySelector('img[src^="blob:"]');
 const a=v.element.querySelector('input');a.focus();Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(a,v.page+'drag');a.dispatchEvent(new Event('input',{bubbles:true}));await wait(50);a.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}));
 const end=performance.now()+20000;while(!image()||v.records.filter(r=>r.crop).at(-1)?.crop.width!==650){if(performance.now()>end)throw Error('no drag frame');await wait(50)}await wait(700);
 const canvas=document.createElement('canvas');canvas.width=canvas.height=1;const ctx=canvas.getContext('2d',{willReadFrequently:true});let visible=null,running=true;
 const phase={wallStart:Date.now(),perf:performance.now()};const dispatches=[];
 const tick=()=>{const el=image();if(el?.complete&&el.naturalWidth){ctx.drawImage(el,Math.floor(el.naturalWidth*.1),Math.floor(el.naturalHeight*.1),1,1,0,0,1,1);const[r,g,b]=ctx.getImageData(0,0,1,1).data;if(b>150&&r<120&&visible===null)visible=performance.now()}if(running)requestAnimationFrame(tick)};requestAnimationFrame(tick);
 const event=(type,x,y,buttons)=>{const el=image(),r=el.getBoundingClientRect(),f=v.records.filter(r=>r.crop).at(-1);dispatches.push({type,x,y,t:performance.now()-phase.perf});el.dispatchEvent(new PointerEvent(type,{bubbles:true,cancelable:true,pointerId:1,pointerType:'mouse',isPrimary:true,button:type==='pointermove'?-1:0,buttons,clientX:r.left+x/f.crop.width*r.width,clientY:r.top+y/f.crop.height*r.height}))};
 event('pointerdown',60,180,1);for(const x of [90,150,220,290,330,360]){await wait(80);event('pointermove',x,180,1)}await wait(80);event('pointerup',360,180,0);await wait(7000);running=false;
 const timeline=v.records.filter(r=>r.at>=phase.perf);if(visible===null)throw Error('drop never presented');
 return 'CLO1025 '+JSON.stringify({input:'drag',dragDispatches:dispatches,dropVisibleMs:visible-phase.perf,clicks:[],burst:{},phase:{wallStart:phase.wallStart,wallEnd:Date.now(),durationMs:performance.now()-phase.perf},timeline,controls:timeline.filter(r=>r.sendId).length,acks:timeline.filter(r=>r.ackSeq).length,delivered:timeline.filter(r=>r.frame).length,presented:null});
}
