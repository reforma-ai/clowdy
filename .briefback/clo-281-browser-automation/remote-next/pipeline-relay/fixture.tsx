// CLO-1025 accounting client (fixture only): the real HostedBrowserPage with HttpTransport, served by Vite on the host.
// Logs with performance.now(): open capability, every stream control sent (id, action, phase, x, y, revision),
// every control-result and ack (JSON text frames), legacy HTTP input requests and their replies, and frames.
import React from 'react';
import {createRoot} from 'react-dom/client';
import HostedBrowserPage from '../../../../packages/app/src/features/browser/HostedBrowserPage';
import {RootStoreProvider} from '../../../../packages/app/src/stores/hooks';
import {HttpTransport} from '../../../../packages/app/src/daemon/httpTransport';
const info=await (await fetch(new URL('./connection.json',import.meta.url))).json();
const legacy=new URLSearchParams(location.search).has('legacy');
const records:any[]=[];
const now=()=>performance.now();
// Text frames are JSON on the stream socket; binary frames are JPEG frames and are logged by the transport below.
const NativeSocket=WebSocket;
class LoggedSocket extends NativeSocket{
 constructor(url:string|URL,protocols?:string|string[]){
  super(url,protocols);
  this.addEventListener('message',(event:MessageEvent)=>{if(typeof event.data!=='string')return;let m:any;try{m=JSON.parse(event.data);}catch{return;}if(m?.type==='control-result')records.push({resultId:m.id,status:m.status,inputEpoch:m.inputEpoch,at:now()});});
 }
 send(data:any){
  if(typeof data==='string'){let m:any;try{m=JSON.parse(data);}catch{m=undefined;}
   if(m?.type==='control')records.push({sendId:m.id,action:m.action?.action,phase:m.action?.phase??null,x:m.action?.x??null,y:m.action?.y??null,revision:m.revision,inputEpoch:m.inputEpoch,at:now()});
   else if(m?.type==='ack')records.push({ackSeq:m.sequence,at:now()});}
  return super.send(data);
 }
}
(window as any).WebSocket=LoggedSocket;
const transport=new HttpTransport({url:location.origin+'/v1/machines/'+info.machineId+'/daemon',token:info.token,backendTunnel:true,isLocal:false,workspaceOperations:legacy?[]:['hosted-browser-stream'],fetch:async(input,init)=>{const body=typeof init?.body==='string'?JSON.parse(init.body):undefined;if(body?.action)records.push({http:body.action,at:now()});return fetch(input,init);}});
let polled=0;
const hostedBrowserCall=transport.hostedBrowser.bind(transport);
transport.hostedBrowser=(...args:any[])=>{
 const request=args[1]??{};
 const action=request.action;
 const sent=now();
 if(action==='click'||action==='scroll'||action==='pointer')records.push({httpSend:action,phase:request.phase??null,x:request.x??null,y:request.y??null,at:sent});
 return (hostedBrowserCall as any)(...args).then((reply:any)=>{
  if(action==='open'&&new URLSearchParams(location.search).has('serial'))delete reply.inputWindow;
  if(action==='open')records.push({openKeyboard:reply?.keyboard===true,openPointer:reply?.pointer===true,inputWindow:reply?.inputWindow,at:now()});
  if(reply?.frame){polled++;records.push({frame:'poll'+polled,bytes:reply.frame.jpeg.length,at:now()});}
  if(action==='click'||action==='scroll'||action==='pointer')records.push({httpResult:action,x:request.x??null,y:request.y??null,at:now()});
  return reply;
 },(error:any)=>{if(action==='click'||action==='scroll'||action==='pointer')records.push({httpResult:action,x:request.x??null,y:request.y??null,error:String(error?.message??error),at:now()});throw error;});
};
const original=transport.openHostedBrowserStream.bind(transport);
transport.openHostedBrowserStream=(project,session,handlers)=>{
 records.push({attach:session,at:now()});
 const stream=original(project,session,{...handlers,onFrame(frame){records.push({frame:frame.sequence,crop:frame.crop,at:now()});handlers.onFrame(frame);}});
 return {
  acknowledge:sequence=>stream.acknowledge(sequence),
  control:(...args)=>stream.control(...args),
  close:()=>{records.push({detach:session,at:now()});stream.close();},
 };
};
const element=document.createElement('div');element.style.cssText='position:fixed;inset:0;display:flex;flex-direction:column;z-index:99999;background:var(--color-surface)';document.body.append(element);
const root=createRoot(element);const app=(window as any).__clowdy.root;
root.render(<RootStoreProvider value={app}><HostedBrowserPage transport={transport} projectId={info.projectId}/></RootStoreProvider>);
(window as any).__real={records,element,page:info.page,legacy};
