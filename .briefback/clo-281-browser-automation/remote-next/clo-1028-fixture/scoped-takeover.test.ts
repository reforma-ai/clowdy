import {afterAll,expect,spyOn,test} from 'bun:test';
import {workerStoreFor} from '../../../../apps/daemon/src/backend/client';
import {HostedTab} from '../../../../apps/daemon/src/browser/hosted';
import {getProject} from '../../../../apps/daemon/src/db/projects';
import {closeFixtures,fixture} from '../../../../apps/daemon/test/backend-workspace-fixture';
import {ScriptEngine,scriptEngines,waitFor} from '../../../../apps/daemon/test/helpers';

afterAll(closeFixtures);
test('real scoped manual takeover drops held pixels and preserves the original form',async()=>{
    let reported:string|undefined;
    const page=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(request){
        if(new URL(request.url).pathname==='/report'){reported=await request.text();return new Response('ok');}
        return new Response(`<title>Scoped takeover</title><input aria-label="Saved form" value="Keep this form" autofocus><button>Next</button><script>addEventListener('click',()=>fetch('/report',{method:'POST',body:document.querySelector('input').value}))</script>`,{headers:{'content-type':'text/html'}});
    }});
    let start!:()=>void;const gate=new Promise<void>(resolve=>{start=resolve;});
    let ready!:()=>void;const held=new Promise<void>(resolve=>{ready=resolve;});
    let release!:()=>void;const released=new Promise<void>(resolve=>{release=resolve;});
    let captured=false;let refused=false;let enabled=false;
    const original=HostedTab.prototype.agentScreenshot;
    const capture=spyOn(HostedTab.prototype,'agentScreenshot').mockImplementation(async function(this:HostedTab,...args){
        const result=await original.apply(this,args);if(!enabled)return result;captured=true;ready();await released;return result;
    });
    const engine=new ScriptEngine(async function*(turn){
        await gate;
        yield* turn.call('computer_js',{title:'Adopt approved tab',code:'await tab.attachSelected(); await tab.getAXState(); await tab.click([50,20]); await tab.pressKey(null,"End"); await tab.typeText(null," 世界🙂"); await tab.pressKey(null,"Backspace"); await tab.typeText(null,"!"); return await tab.getAXState({full:true})'});
        enabled=true;
        try{yield* turn.call('computer_js',{title:'Held scoped screenshot',code:'return await tab.screenshot()'});}
        catch{refused=true;}
        yield{type:'done',result:'Scoped capture complete'};
    });
    const f=await fixture({engines:scriptEngines(engine)});
    const project=f.h.openRepo();workerStoreFor(f.h.config.dataDir).link(project.id,f.backendId,f.space.id);
    const place={folderId:getProject(f.h.store.db,project.id)!.folders[0].id};
    const post=async(path:string,body:unknown)=>{
        const response=await f.remote(f.client.token,path,'POST',{headers:{'content-type':'application/json'},body:JSON.stringify(body)});
        expect(response.status).toBe(200);return await response.json() as any;
    };
    const sessionId=crypto.randomUUID();
    const {target}=await post(`projects/${project.id}/browser-target`,{action:'open-manual',sessionId,url:page.url.href,place});
    await post(`projects/${project.id}/browser-target`,{action:'select',sessionId,tabId:target.tabId,place});
    const created=await post('commands',{type:'chat.create',requestId:crypto.randomUUID(),projectId:project.id,engine:'fake'});
    const started=await post('commands',{type:'chat.send',requestId:crypto.randomUUID(),chatId:created.data.chat.id,text:'Adopt fixture'});
    const runId=started.data.runId;
    await Bun.sleep(100);start();
    await held;expect(captured).toBe(true);
    try{
        await post(`projects/${project.id}/browser-preview`,{action:'click',sessionId,x:0.05,y:0.04});
        await waitFor(()=>reported==='Keep this form 世界!','manual input preserves form');
        release();
        await waitFor(()=>refused,'held scoped screenshot refused after manual takeover');
        expect(refused).toBe(true);
        const same=await post(`projects/${project.id}/browser-target`,{action:'resolve-run',runId,tabId:target.tabId,place});
        expect(same.target.sessionId).toBe(sessionId);expect(same.target.tabId).toBe(target.tabId);expect(same.target.url).toBe(page.url.href);
        const frame=await post(`projects/${project.id}/browser-preview`,{action:'frame',sessionId});expect(frame.frame.url).toBe(page.url.href);
        await post(`projects/${project.id}/browser-preview`,{action:'close',sessionId});
        const closed=await f.remote(f.client.token,`projects/${project.id}/browser-target`,'POST',{headers:{'content-type':'application/json'},body:JSON.stringify({action:'resolve-run',runId,tabId:target.tabId,place})});
        expect(closed.ok).toBe(false);
    }finally{release();capture.mockRestore();page.stop(true);}
},60000);
