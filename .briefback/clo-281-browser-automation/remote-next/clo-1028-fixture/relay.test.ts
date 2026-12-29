/** Disposable Linux-only scaffold; generated credentials belong only in an ephemeral output mount. */
import { expect, test } from 'bun:test';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { defaultAutopilotPolicy } from '@clowdy/protocol';
import { getProject } from '../../../../apps/daemon/src/db/projects';
import { workerStoreFor } from '../../../../apps/daemon/src/backend/client';
import { closeFixtures, fixture } from '../../../../apps/daemon/test/backend-workspace-fixture';
import { ScriptEngine, scriptEngines, waitFor, git } from '../../../../apps/daemon/test/helpers';

const output = process.env.CLO1028_CONNECTION;
if (process.platform !== 'linux' || !output) throw new Error('Disposable Linux and ephemeral connection output required');
test('CLO-1028 actual approval and panel scaffold', async () => {
    const page = Bun.serve({hostname:'127.0.0.1',port:0,fetch:()=>new Response(
        '<meta charset="utf-8"><title>Approved hosted run</title><h1>Same hosted tab</h1><input aria-label="Editor"><button onclick="this.textContent=\'Clicked\'">Fixture action</button>',
        {headers:{'content-type':'text/html'}})});
    const pageUrl = `http://approval.clo1028.test:${page.port}/`;
    let releaseFirstTool!: () => void;
    let startingResponseEnded=false;
    const firstToolGate=new Promise<void>(resolve=>{releaseFirstTool=resolve;});
    let resumeAfterManual:()=>void=()=>{};let nextToolRefused=false;
    const engine = new ScriptEngine(async function* (turn) {
        await firstToolGate;
        expect(startingResponseEnded).toBe(true);
        yield* turn.call('computer_js', {title:'Open approved hosted fixture',code:turn.options.prompt.includes('Adopt selected')?'await tab.attachSelected(); return await tab.getAXState()':`await tab.goto(${JSON.stringify(pageUrl)}); return await tab.getAXState()`});
        if(turn.options.prompt.includes('Adopt selected')){
            await new Promise<void>(resolve=>{resumeAfterManual=resolve;turn.signal.addEventListener('abort',()=>resolve(),{once:true});});
            try{yield* turn.call('computer_js',{title:'Verify takeover fence',code:'return await tab.getAXState()'});}catch{nextToolRefused=true;}
        }
        yield {type:'done',result:'Fixture run completed'};
    });
    const f = await fixture({engines:scriptEngines(engine)},{port:5890,web:{respond:()=>undefined}});
    const project = f.h.openRepo();
    workerStoreFor(f.h.config.dataDir).link(project.id,f.backendId,f.space.id);
    let connection: Record<string,unknown>;
    const writeConnection=()=>{if(connection)writeFileSync(output,JSON.stringify(connection));};
    const command = async (body: object) => {
        const response = await f.remote(f.client.token,'commands','POST',{headers:{'content-type':'application/json'},body:JSON.stringify({...body,requestId:crypto.randomUUID()})});
        const reply = await response.json() as {ok:boolean;data:any;error?:unknown};
        if(!reply.ok)throw Error(JSON.stringify(reply.error));return reply.data;
    };
    const {chat} = await command({type:'chat.create',projectId:project.id,engine:'fake',autopilotPolicy:defaultAutopilotPolicy('off')});
    const otherPath=project.path+'/.fixture-other-worktree';
    git(project.path,'worktree','add','-b','fixture-other',otherPath);
    const {chat:otherChat}=await command({type:'chat.create',projectId:project.id,engine:'fake',workspace:{mode:'existing',path:otherPath}});
    const {runId} = await command({type:'chat.send',chatId:chat.id,text:'Open the fixture page'});
    startingResponseEnded=true;
    // Deliberately let the authenticated starting request and its relay scope finish before first tool admission.
    await Bun.sleep(100);
    releaseFirstTool();
    const bridge = createServer(socket=>{
        const target = connect(5890,'127.0.0.1');socket.pipe(target).pipe(socket);
        socket.on('error',()=>target.destroy());target.on('error',()=>socket.destroy());
    });
    bridge.listen(5891,'0.0.0.0');
    const health=await(await f.remote(f.client.token,'health')).json() as {workspace:{operations:string[];revision:number}};
    expect(health.workspace.operations).toContain('hosted-browser-target');
    connection={otherChatId:otherChat.id,otherWorkspaceId:otherChat.workspace?.id,operations:health.workspace.operations,workspaceRevision:health.workspace.revision,backendId:f.backendId,chatId:chat.id,token:f.client.token,machineId:f.machine.id,projectId:project.id,place:{folderId:getProject(f.h.store.db,project.id)!.folders[0].id},runId,page:pageUrl};
    writeConnection();
    const controlPath='/evidence/control.json';
    let controlling=false;
    const controlTimer=setInterval(async()=>{
        if(controlling || !existsSync(controlPath))return;
        controlling=true;
        try {
            const control=JSON.parse(readFileSync(controlPath,'utf8'));unlinkSync(controlPath);
            if(control.action==='probe'){resumeAfterManual();await waitFor(()=>nextToolRefused,'next agent tool refused after viewer takeover',3000);connection.modernTakeover={nextToolRefused};writeConnection();return;}
            const run=f.h.run(control.runId);
            const execution=f.h.daemon.services.hostedExecutions!.read({runId:run.id,chatId:run.chatId!})!;
            expect(execution).toBeDefined();
            const response=await f.call(f.client.token,'/v1/session/revoke','POST');
            expect(response.status).toBe(200);
            await waitFor(()=>execution.lifetime.aborted,'no-viewer execution push revocation',3000);
            connection.revocation={executionWasActive:true,lifetimeAborted:execution.lifetime.aborted};writeConnection();
        } catch(error) {connection.revocation={error:String(error)};writeConnection();}
    },100);
    try { await new Promise<void>(resolve=>process.on('SIGTERM',resolve)); }
    finally {clearInterval(controlTimer);bridge.close();page.stop(true);await closeFixtures();}
},600_000);
