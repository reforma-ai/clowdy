import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import HostedBrowserPage from '../../../../packages/app/src/features/browser/HostedBrowserPage';
import { HttpTransport } from '../../../../packages/app/src/daemon/httpTransport';
import { RootStoreProvider } from '../../../../packages/app/src/stores/hooks';
import { ApprovalCard } from '../../../../packages/app/src/stream/ApprovalCard';
import { defaultAutopilotPolicy } from '../../../../packages/protocol/src';
import type { HostedBrowserTarget, StreamItem } from '../../../../packages/protocol/src';

// Generated fixture credentials are ephemeral and removed by the runner; no production account is used.
const info = await (await fetch('/__clo1028/connection')).json();
const records: unknown[] = [];
const transport = new HttpTransport({
    url: `${location.origin}/v1/machines/${info.machineId}/daemon`, token: info.token,
    backendTunnel: true, isLocal: false, workspaceOperations: info.operations,
    fetch:async(input,init)=>{if(typeof init?.body==='string'){try{const body=JSON.parse(init.body);if(body.action)records.push({httpAction:body.action});}catch{}}return fetch(input,init);},
});
const openStream=transport.openHostedBrowserStream.bind(transport);
transport.openHostedBrowserStream=(project,session,handlers)=>{
 const stream=openStream(project,session,{...handlers,onFrame(frame){records.push({frame:frame.sequence,url:frame.url,bytes:frame.data.byteLength});handlers.onFrame(frame);},onControlResult(message){records.push({controlResult:message});handlers.onControlResult?.(message);},onError(error){records.push({error:error.message});handlers.onError(error);}});
 return {acknowledge:sequence=>stream.acknowledge(sequence),control:(action,revision,inputEpoch)=>{records.push({manualControl:action.action,revision,inputEpoch});return stream.control(action,revision,inputEpoch);},close:()=>stream.close()};
};
const element = document.createElement('div');
element.style.cssText = 'position:fixed;inset:0;display:flex;flex-direction:column;background:var(--color-surface);z-index:99999';
document.body.append(element);
element.addEventListener('error',event=>{if(event.target instanceof HTMLImageElement)records.push({imageError:true,source:event.target.src.slice(0,40),width:event.target.naturalWidth});},true);
const root = createRoot(element);
let shown = true;
let polling=true;
let projectId = info.projectId;
let target: HostedBrowserTarget | undefined;
const place = {folder:{id:info.place.folderId,name:'Fixture',path:'/fixture'}};
function Surface() {
    const [items, setItems] = useState<StreamItem[]>([]);
    useEffect(() => {
        let active = true;
        const tick = async () => {
            if(!polling)return;
            const value = await transport.getItems({ runId: info.runId });
            if (active) setItems(value);
        };
        void tick();
        const timer = setInterval(() => void tick(), 200);
        return () => { active = false; clearInterval(timer); };
    }, []);
    return <RootStoreProvider value={(window as any).__clowdy.root}>
        <div data-fixture-approval>{items.map(item => item.body.kind === 'approval' ? <ApprovalCard key={item.id}
            approval={item.body} onDecide={async decision => {
                records.push({ decision, approvalId: item.body.kind === 'approval' && item.body.approvalId });
                if (item.body.kind === 'approval') await transport.command({ type: 'run.decide', runId: info.runId, approvalId: item.body.approvalId, decision });
            }} /> : null)}</div>
        <div style={{display:'flex',flex:1,minHeight:0}}>{shown && <HostedBrowserPage transport={transport}
            projectId={projectId} target={target} />}</div>
    </RootStoreProvider>;
}
const draw = () => root.render(<Surface />);
draw();
(window as any).__hostedAdmissionFixture = {
    records, element, transport, info,
    // Real transport/authority endpoint; metadata is never accepted from an agent string.
    showRunTarget: async (tabId: string) => {
        target = await transport.resolveHostedRunTarget(info.projectId,{runId:info.runId,tabId,place:info.place});
        draw();return target;
    },
    openAndAdopt: async () => {
        const manual = await transport.openHostedBrowserTarget(info.projectId,{sessionId:crypto.randomUUID(),url:info.page+'manual?keep=1',place:info.place});
        await transport.selectHostedBrowserTarget(info.projectId,{sessionId:manual.sessionId,tabId:manual.tabId,place:info.place});
        target=manual;draw();
        const created=await transport.command({type:'chat.create',projectId:info.projectId,engine:'fake',autopilotPolicy:defaultAutopilotPolicy('off')});
        if(!created.ok || !('chat' in created.data))throw Error('Manual adoption chat unavailable');
        const started=await transport.command({type:'chat.send',chatId:created.data.chat.id,text:'Adopt selected fixture'});
        if(!started.ok || !('runId' in started.data))throw Error('Manual adoption execution unavailable');
        info.runId=started.data.runId;
        return {manual,runId:info.runId};
    },
    hide: () => { polling=false; shown = false; draw(); }, show: () => { polling=true; shown = true; draw(); },
    switchProject: (value: string) => { projectId = value; target = undefined; draw(); },
    disconnect: () => transport.close(),
};
