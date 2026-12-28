import React from 'react';
import { createRoot } from 'react-dom/client';
import HostedBrowserPage from '../../../../packages/app/src/features/browser/HostedBrowserPage';
import { RootStoreProvider } from '../../../../packages/app/src/stores/hooks';
import { FixtureTransport } from '../../../../packages/app/src/daemon/fixtureTransport';
import { TransportError } from '../../../../packages/app/src/daemon/transport';

const mode = 'stream';
const favicon = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAAO0lEQVR4AezXwQkAMAgDwOJ03afTdhodwacgF8g/3C/x383JxhmOAQQIECBAgAABAgQIECBAYL9Ad74LAAD//9KeXXIAAAAGSURBVAMA91NSoep1eTEAAAAASUVORK5CYII=';
const canvas = document.createElement('canvas');
canvas.width = 800; canvas.height = 600;
const c = canvas.getContext('2d')!;
c.fillStyle = '#fafafa'; c.fillRect(0, 0, 800, 600);
c.fillStyle = '#202020'; c.font = '28px sans-serif'; c.fillText('Disposable hosted page', 40, 60);
c.font = '18px sans-serif'; c.fillText('Stream frame from the selected device', 40, 105);
c.fillStyle = '#4f83f3'; c.fillRect(40, 150, 180, 44); c.fillStyle = 'white'; c.fillText('Fixture button', 60, 178);
const jpeg = canvas.toDataURL('image/jpeg').split(',')[1];
const controls = {canGoBack: true, canGoForward: false, viewport: null};
let handlers: any;
const requests: any[] = [];
const transport = new FixtureTransport();
Object.defineProperty(transport, 'capabilities', {value: {...transport.capabilities, hostedBrowserStream: mode === 'stream'}});
transport.hostedBrowser = async (_project, action) => {
    requests.push(action);
    if(mode === 'loading') return new Promise(() => {});
    if(mode === 'error') throw new TransportError('The hosted browser stream disconnected', 503);
    if(mode === 'install') throw new TransportError('Browser unavailable', 503, undefined, {reason:'browser_not_installed'});
    return {frame: {jpeg, url:'http://fixture.test/disposable', controls}};
};
transport.installHostedBrowser = async () => ({installed:false, canInstall:true});
transport.getHostedBrowserSetup = async () => ({installed:false, canInstall:true});
transport.openHostedBrowserStream = (_project, _session, h) => {
    handlers = h; requests.push({attach:_session});
    const timer = setTimeout(() => handlers.onFrame({sequence:1, revision:0, format:'jpeg',
        data: Uint8Array.from(atob(jpeg), char => char.charCodeAt(0)), url:'http://fixture.test/disposable', controls,
        crop:{x:0,y:0,width:800,height:600},favicon}), 100);
    return {acknowledge: sequence => { requests.push({ack:sequence}); return true; }, control: (action, revision) => {
        requests.push({action, revision}); return true;
    }, close: () => clearTimeout(timer)};
};
const element = document.createElement('div');
element.style.cssText = 'display:flex;flex-direction:column;position:fixed;inset:0;z-index:99999;background:var(--color-surface)';
document.body.append(element);
const root = (window as any).__clowdy.root;
const fixtureRoot = createRoot(element);
const draw = () => fixtureRoot.render(<RootStoreProvider value={root}><HostedBrowserPage transport={transport} projectId={root.selectedProjectId}/></RootStoreProvider>);
draw();
(window as any).__hostedVisual = {requests, transport, element, hide:()=>fixtureRoot.render(null), show:draw, omit:()=>handlers.onFrame({sequence:2,revision:0,format:'jpeg',data:Uint8Array.from(atob(jpeg), char=>char.charCodeAt(0)),url:'http://fixture.test/disposable',controls,crop:{x:0,y:0,width:800,height:600}})};
