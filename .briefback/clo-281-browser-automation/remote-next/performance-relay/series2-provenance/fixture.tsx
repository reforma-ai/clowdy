// CLO-1025 client: the real HostedBrowserPage with HttpTransport, served by Vite on the host.
// Records frames, acknowledgements, controls and HTTP actions with performance.now() for the probe.
import React from 'react';
import {createRoot} from 'react-dom/client';
import HostedBrowserPage from '../../../../packages/app/src/features/browser/HostedBrowserPage';
import {RootStoreProvider} from '../../../../packages/app/src/stores/hooks';
import {HttpTransport} from '../../../../packages/app/src/daemon/httpTransport';
const info=await (await fetch(new URL('./connection.json',import.meta.url))).json();
const legacy=new URLSearchParams(location.search).has('legacy');
const records:any[]=[];
const transport=new HttpTransport({url:location.origin+'/v1/machines/'+info.machineId+'/daemon',token:info.token,backendTunnel:true,isLocal:false,workspaceOperations:legacy?[]:['hosted-browser-stream'],fetch:async(input,init)=>{const body=typeof init?.body==='string'?JSON.parse(init.body):undefined;if(body?.action)records.push({http:body.action,at:performance.now()});return fetch(input,init);}});
let polled=0;
const hostedBrowserCall=transport.hostedBrowser.bind(transport);
transport.hostedBrowser=(...args:any[])=>(hostedBrowserCall as any)(...args).then((reply:any)=>{if(reply?.frame){polled++;records.push({frame:'poll'+polled,bytes:reply.frame.jpeg.length,at:performance.now()});}return reply;});
const original=transport.openHostedBrowserStream.bind(transport);
transport.openHostedBrowserStream=(project,session,handlers)=>{
 records.push({attach:session,at:performance.now()});
 const stream=original(project,session,{...handlers,onFrame(frame){records.push({frame:frame.sequence,crop:frame.crop,at:performance.now()});handlers.onFrame(frame);}});
 return {
  acknowledge:sequence=>{records.push({ack:sequence,at:performance.now()});return stream.acknowledge(sequence);},
  control:(action,revision)=>{records.push({control:action.action,at:performance.now()});return stream.control(action,revision);},
  close:()=>{records.push({detach:session,at:performance.now()});stream.close();},
 };
};
const element=document.createElement('div');element.style.cssText='position:fixed;inset:0;display:flex;flex-direction:column;z-index:99999;background:var(--color-surface)';document.body.append(element);
const root=createRoot(element);const app=(window as any).__clowdy.root;
root.render(<RootStoreProvider value={app}><HostedBrowserPage transport={transport} projectId={info.projectId}/></RootStoreProvider>);
(window as any).__real={records,element,page:info.page};
