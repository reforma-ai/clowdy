import {readFileSync,readdirSync} from 'node:fs';
const folder=new URL('.',import.meta.url),info=JSON.parse(readFileSync(new URL('connection.json',folder)));
const ids=new Set();for(const file of readdirSync(folder)){if(file.endsWith('.log')){const s=readFileSync(new URL(file,folder),'utf8');for(const m of s.matchAll(/"sessionId":"([a-f0-9-]+)"/g))ids.add(m[1]);}}
for(const sessionId of ids)await fetch(`http://127.0.0.1:5391/v1/machines/${info.machineId}/daemon/v1/projects/${info.projectId}/browser-preview?stream=1`,{method:'POST',headers:{authorization:`Bearer ${info.token}`,'x-clowdy-backend-protocol':'1','content-type':'application/json'},body:JSON.stringify({action:'close',sessionId})});
