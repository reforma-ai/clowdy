import {readFileSync} from 'node:fs';
const mode = process.argv[2] || 'stream';
const width = process.argv[3] || '650';
const base = '.';
const importEval = `import('/@fs/${base}/.briefback/clo-281-browser-automation/remote-next/visual-clo1017/fixture.tsx').then(()=>true)`;
const enter = readFileSync('/tmp/clo1017-visual-enter.js','utf8');
const evidence = `(async()=>{await new Promise(r=>setTimeout(r,700)); const v=window.__hostedVisual;const image=v.element.querySelector('img');return {requests:v.requests, image:image&&{src:image.src.slice(0,20),width:image.naturalWidth,height:image.naturalHeight,rect:image.getBoundingClientRect().toJSON(),style:getComputedStyle(image).cssText},text:v.element.textContent.slice(-200)}})()`;
const child = Bun.spawn(['bun','scripts/screenshot.ts','--url',`http://127.0.0.1:5387/?fixtures=static&visualMode=${mode}`,'--out',`/tmp/clo1017-${mode}-${width}.png`,'--width',width,'--height','680','--eval',importEval,'--eval',`new Promise(r=>setTimeout(()=>r(true),200))`,'--eval',enter,'--eval',evidence, ...(process.argv[4] ? ['--eval', `(async()=>{const v=window.__hostedVisual; const im=v.element.querySelector('img'); const rect=im.getBoundingClientRect();im.dispatchEvent(new MouseEvent('click',{bubbles:true,button:0,clientX:rect.x+rect.width/2,clientY:rect.y+rect.height/2}));v.hide();await new Promise(r=>setTimeout(r,100));v.show();await new Promise(r=>setTimeout(r,400));return v.requests})()`] : []),'--delay','100'],{cwd:base+'/apps/desktop',stdout:'inherit',stderr:'inherit'});
process.exit(await child.exited);
