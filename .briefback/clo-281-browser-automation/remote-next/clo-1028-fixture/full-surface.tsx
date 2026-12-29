import React,{useEffect,useState} from 'react';
import {createRoot} from 'react-dom/client';
import {observer} from 'mobx-react-lite';
import {RootStore} from '../../../../packages/app/src/stores/RootStore';
import {RootStoreProvider,ProjectProvider,ProjectUiProvider} from '../../../../packages/app/src/stores/hooks';
import {FixtureTransport} from '../../../../packages/app/src/daemon/fixtureTransport';
import {HttpTransport} from '../../../../packages/app/src/daemon/httpTransport';
import {BrowserSitePreview} from '../../../../packages/app/src/stream/BrowserSitePreview';
import {ApprovalCard} from '../../../../packages/app/src/stream/ApprovalCard';
import {SidePanel} from '../../../../packages/app/src/features/sidePanel/SidePanel';
import {panelPlace} from '../../../../packages/app/src/features/sidePanel/currentPlace';
const info=await(await fetch('/__clo1028/connection')).json();
const base=`${location.origin}/v1/machines/${info.machineId}/daemon`;
const transport=new HttpTransport({url:base,token:info.token,backendTunnel:true,isLocal:false,workspaceOperations:info.operations});
const targets:any[]=[];const sessions:string[]=[];
const resolveTarget=transport.resolveHostedRunTarget.bind(transport);transport.resolveHostedRunTarget=async(...args)=>{const target=await resolveTarget(...args);targets.push(target);return target;};
const openStream=transport.openHostedBrowserStream.bind(transport);transport.openHostedBrowserStream=(project,session,handlers)=>{sessions.push(session);return openStream(project,session,handlers);};
const store=new RootStore(new FixtureTransport(),{storage:{getItem:()=>null,setItem(){}},
    ensureWorkspace:async()=>({daemonId:`enrolled:fixture:${info.machineId}`,url:base,token:info.token,status:'connected',backendTunnel:true,capabilities:{revision:info.workspaceRevision,operations:info.operations}}),
    createEnrolledTransport:()=>transport});
await store.load();
await store.openEnrolledDaemon({connectionId:'fixture',machineId:info.machineId,backendId:info.backendId});
store.selectProject(info.projectId,{instant:true,daemonId:`enrolled:fixture:${info.machineId}`});
const state=store.projectState(info.projectId)!;await state.load();
const ui=store.ui.forProject(info.projectId);ui.openChat(info.chatId);
const element=document.createElement('div');element.style.cssText='position:fixed;inset:0;display:flex;background:var(--color-surface);z-index:99999';document.body.append(element);
const Surface=observer(()=>{
    const[items,setItems]=useState<any[]>([]);
    useEffect(()=>{const timer=setInterval(()=>void transport.getItems({runId:info.runId}).then(setItems),200);return()=>clearInterval(timer);},[]);
    const opened=items.find(item=>item.body.kind==='tool'&&item.body.name==='browser'&&item.body.input?.tabId)?.body.input;
    return <RootStoreProvider value={store}><ProjectProvider value={state}><ProjectUiProvider value={ui}>
        <main style={{flex:1,minWidth:0}}>{items.map(item=>item.body.kind==='approval'?<ApprovalCard key={item.id} approval={item.body} onDecide={decision=>transport.command({type:'run.decide',runId:info.runId,approvalId:item.body.approvalId,decision}).then(()=>{})}/>:null)}
            <div data-fixture-preview>{opened&&<BrowserSitePreview url={opened.url} title={opened.pageTitle} tabId={opened.tabId} runId={info.runId} browserHost="hosted"/>}</div>
        </main>{ui.sidePanelOpen&&<SidePanel expanded={false} animateOnMount={false}/>}
    </ProjectUiProvider></ProjectProvider></RootStoreProvider>;
});
createRoot(element).render(<Surface/>);
(window as any).__fullSurface={store,state,ui,transport,info,element,targets,sessions,place:()=>panelPlace(state,ui)};
