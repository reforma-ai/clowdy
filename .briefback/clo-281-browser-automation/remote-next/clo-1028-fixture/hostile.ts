/** Runs only inside the disposable fixture container; credentials remain in memory. */
import assert from 'node:assert/strict';
import {readdirSync} from 'node:fs';
import {BackendStore} from '../../../../apps/daemon/src/backend/store';
import {BackendClientTrust} from '../../../../apps/daemon/src/backend/clientTrust';
const info=await Bun.file('/evidence/connection.json').json();
const directory=readdirSync('/tmp').find(name=>name.startsWith('workspace-tunnel-'));
if(!directory)throw Error('Disposable backend missing');
const store=await BackendStore.openSqlite('/tmp/'+directory);
try {
    const second=await store.db.write(async tx=>{
        const principal=await store.authenticate(tx,info.token);
        if(principal.kind!=='client')throw Error('Fixture principal unavailable');
        const issued=await store.issue(tx,{backendId:info.backendId,kind:'client',userId:principal.userId});
        const trust=new BackendClientTrust(store);
        const firstId=await store.credentialId(tx,info.token);
        const secondId=await store.credentialId(tx,issued.token);
        const request=await trust.request(tx,principal.userId,secondId,{name:'Fixture second client'});
        const code=await trust.code(tx,principal.userId,firstId,request.id);
        assert.equal(await trust.confirm(tx,principal.userId,secondId,request.id,code.code),true);
        return issued.token;
    });
    const base=`http://127.0.0.1:5890/v1/machines/${info.machineId}/daemon/v1`;
    const request=async(token:string,path:string,body?:unknown)=>fetch(base+path,{method:body?'POST':'GET',headers:{authorization:`Bearer ${token}`,'x-clowdy-backend-protocol':'1',...(body?{'content-type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});
    const items=await(await request(info.token,`/runs/${info.runId}/items?after=0`)).json();
    const opened=items.find((item:any)=>item.body.kind==='tool'&&item.body.input?.tabId).body.input;
    const route=`/projects/${info.projectId}/browser-target`;
    const valid={action:'resolve-run',runId:info.runId,tabId:opened.tabId,place:info.place};
    const baseline=await request(info.token,route,valid);assert.equal(baseline.status,200);
    const target=(await baseline.json()).target;
    const otherClient=await request(second,route,valid);assert.ok(otherClient.status>=400);
    assert.ok(!('target' in await otherClient.json()));
    const wrongPlace=await request(info.token,route,{...valid,place:{...info.place,workspaceId:info.otherWorkspaceId}});assert.ok(wrongPlace.status>=400);
    assert.ok(!('target' in await wrongPlace.json()));
    const wrongTab=await request(info.token,route,{...valid,tabId:'not-the-approved-tab'});assert.ok(wrongTab.status>=400);
    assert.ok(!('target' in await wrongTab.json()));
    const after=await request(info.token,route,valid);assert.equal(after.status,200);assert.deepEqual((await after.json()).target,target);
    console.log(JSON.stringify({otherClient:otherClient.status,wrongRegisteredPlace:wrongPlace.status,wrongTab:wrongTab.status,targetUnchanged:true}));
} finally {await store.close();}
