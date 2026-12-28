import { readFileSync } from 'node:fs';
const base = process.cwd();
const width = process.argv[2] || '650';
const omit = process.argv[3] === 'omit';
const dir = base + '/.briefback/clo-281-browser-automation/remote-next/favicon-visual';
const enter = readFileSync(base + '/.briefback/clo-281-browser-automation/remote-next/visual-clo1017/clo1017-visual-enter.js', 'utf8');
const evidence = `(async()=>{await new Promise(r=>setTimeout(r,500));const v=window.__hostedVisual;${omit ? 'v.omit();await new Promise(r=>setTimeout(r,150));' : ''}const icon=[...v.element.querySelectorAll('img')].find(i=>i.src.startsWith('data:image/png;'));const placeholder=v.element.querySelector('svg[data-placeholder]');return {icon:icon&&{srcPrefix:icon.src.slice(0,30),naturalWidth:icon.naturalWidth,rect:icon.getBoundingClientRect().toJSON()},placeholder:!!placeholder,requests:v.requests}})()`;
const child = Bun.spawn(['bun','scripts/screenshot.ts','--url','http://127.0.0.1:5395/?fixtures=static','--out',`${dir}/favicon-${width}${omit ? '-omit' : ''}.png`,'--width',width,'--height','680','--eval',`import('/@fs/${dir}/fixture.tsx').then(()=>true)`,'--eval','new Promise(r=>setTimeout(()=>r(true),200))','--eval',enter,'--eval',evidence,'--delay','100'],{cwd:base+'/apps/desktop',stdout:'inherit',stderr:'inherit'});
process.exit(await child.exited);
