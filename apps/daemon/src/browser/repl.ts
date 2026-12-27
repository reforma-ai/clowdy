import {
    BROWSER_DISABLED_MESSAGE,
    BROWSER_ERROR,
    BROWSER_VIEWPORT_LIMITS,
    browserActionSchema,
    browserContextSchema,
    browserTabInventorySchema,
    MAX_ATTACHMENTS_PER_MESSAGE,
    safeBrowserError,
} from '@clowdy/protocol';

import { cut } from '../runs/tool-kit';
import { BRIDGE_SOURCE } from '../sandbox/bridge';
import { createEngine, SANDBOX_LIMITS, SandboxRun } from '../sandbox/engine';
import { prepareComputerScript } from './computer-script';

import type { BrowserAction, BrowserContext, BrowserImage } from '@clowdy/protocol';
import type { BrowserBroker, BrowserOwner } from './broker';
import type { HostedAdmission } from './hostedAdmission';

const MANUAL = `Browser JavaScript:
Each call runs in a fresh sandbox: variables do not persist. The controlled tab and its page state carry across calls in the run. Chain awaited actions within one call; return a value or use log(value) to see it. Action methods return text, including notices. A successful navigation or input normally gets an automatic accessibility diff if no later observation was made.

Start with await tab.attachSelected() to attach the currently selected browser tab in this space (web page or local file; local files do not allow arbitrary file navigation), or await tab.goto('https://example.com/') to open a URL. Site access may require the user's approval.

Read, act, then read again to verify. await tab.getAXState({mode: 'interactive', full: true}) reads numbered accessibility refs. Both options are optional: mode is 'viewport' (default), 'full' or 'interactive'; subsequent reads are diffs unless full is true. Use current refs and read again after page changes or a stale-ref error. Batch predictable actions, but observe between steps when the next action depends on the page. For example:
  await tab.goto('https://example.com/'); return await tab.getAXState();
  await tab.click(2); return await tab.getAXState(); // use a ref from your own fresh read

Methods (all async; optional arguments marked ?):
  tab.find({role?, name?, text?, max?}) // returns matching lines
  tab.click(target, {count?, button?, modifiers?}?), tab.hover(target), tab.drag(from, to, {steps?}?)
  tab.typeText(refOrNull, text), tab.pressKey(refOrNull, key), tab.setValue(ref, value), tab.selectOption(ref, option)
  tab.scroll(target, direction, pages?), tab.back(), tab.forward(), tab.reload()
  tab.screenshot({clip?: {x,y,width,height}, fullPage?: boolean}?), tab.wait(ms), tab.logs({levels?, limit?}?)
  tab.setViewport({width, height, mobile?, deviceScaleFactor?}), tab.resetViewport(), tab.getViewport() // draw the page at a device size (${BROWSER_VIEWPORT_LIMITS.minSize}-${BROWSER_VIEWPORT_LIMITS.maxSize} px, ratio ${BROWSER_VIEWPORT_LIMITS.minRatio}-${BROWSER_VIEWPORT_LIMITS.maxRatio}; mobile adds touch and a mobile user agent), back to the panel's size, or read {width, height, deviceScaleFactor, mobile, emulated}
  tab.dialog.accept(text?), tab.dialog.dismiss(), tab.requestUserTakeover(reason, message?)
Targets are ref numbers, {x,y}, or [x,y]; coordinates are viewport CSS pixels. Null for typeText or pressKey targets the focused element. Click buttons: left, middle, right; modifiers: alt, control, meta, shift. Scroll direction: up, down, left, right. Takeover reasons: authentication, captcha, user_requested, other. Wait accepts 0–10000 ms. Scripts are limited to 32 KiB, 200 actions and 45 seconds per call; text output is capped at 24000 characters. Up to ${MAX_ATTACHMENTS_PER_MESSAGE} requested screenshots per call are returned as images; use them when visual detail helps. Do not combine screenshot clip and fullPage.

Browser control is released after two minutes of browser inactivity. The tab stays open. Use tab.goto(url) or tab.attachSelected() to regain control if needed. If an action fails, inspect the error and read the page again when available; reopening may be required. Respect a pause or denial. Ask the user before entering passwords, paying, or taking irreversible actions. For authentication or CAPTCHA, request user takeover and end the turn.`;

const RUNTIME = `(host) => {
'use strict';${BRIDGE_SOURCE}
const then = Promise.prototype.then;
const call = async (action) => parse(await host.action(toText(action, 'action')));
const target = value => typeof value === 'number' ? {ref:value} : Array.isArray(value) ? {x:value[0],y:value[1]} : value;
const viewportSide = (value,name) => { if(!Number.isInteger(value)||value<${BROWSER_VIEWPORT_LIMITS.minSize}||value>${BROWSER_VIEWPORT_LIMITS.maxSize})throw new Error('Viewport '+name+' must be a whole number from ${BROWSER_VIEWPORT_LIMITS.minSize} to ${BROWSER_VIEWPORT_LIMITS.maxSize}'); return value; };
const viewportOptions = options => {
  if(!options||typeof options!=='object'||Array.isArray(options)||Object.keys(options).some(k=>!['width','height','mobile','deviceScaleFactor'].includes(k)))throw new Error('Invalid viewport options');
  const result={width:viewportSide(options.width,'width'),height:viewportSide(options.height,'height')};
  if(options.mobile!==undefined){ if(typeof options.mobile!=='boolean')throw new Error('Viewport mobile must be true or false'); result.mobile=options.mobile; }
  if(options.deviceScaleFactor!==undefined){ const ratio=options.deviceScaleFactor; if(typeof ratio!=='number'||!isFinite(ratio)||ratio<${BROWSER_VIEWPORT_LIMITS.minRatio}||ratio>${BROWSER_VIEWPORT_LIMITS.maxRatio})throw new Error('Viewport deviceScaleFactor must be a number from ${BROWSER_VIEWPORT_LIMITS.minRatio} to ${BROWSER_VIEWPORT_LIMITS.maxRatio}'); result.deviceScaleFactor=ratio; }
  return result;
};
const tab = {
 attachSelected: () => call({type:'attachSelected'}),
 goto: url => call({type:'goto',url}),
 back: () => call({type:'navigate',history:'back'}), forward: () => call({type:'navigate',history:'forward'}), reload: () => call({type:'navigate',history:'reload'}),
 getAXState: (options={}) => call({...options,type:'observe'}), find: (options={}) => call({...options,type:'find'}),
 click: (value,options={}) => call({...options,type:'click',target:target(value)}), hover: value => call({type:'hover',target:target(value)}),
 drag: (from,to,options={}) => call({...options,type:'drag',from:target(from),to:target(to)}),
 typeText: (ref,text) => call({type:'type',ref,text}), pressKey: (ref,key) => call({type:'key',ref,key}),
 setValue: (ref,value) => call({type:'setValue',ref,value}), selectOption: (ref,option) => call({type:'select',ref,option}),
 scroll: (value,direction,pages) => call({type:'scroll',target:target(value),direction,pages}),
 screenshot: (options={}) => call({...options,type:'screenshot'}), wait: ms => call({type:'wait',ms}), logs: (options={}) => call({...options,type:'logs'}),
 dialog: {accept: text => call({type:'dialog',action:'accept',text}), dismiss: () => call({type:'dialog',action:'dismiss'})},
 requestUserTakeover: (reason,message) => call({type:'handoff',reason,message}),
 setViewport: options => call({...viewportOptions(options),type:'viewport'}), resetViewport: () => call({type:'viewport',reset:true}),
 getViewport: async () => parse(await call({type:'viewport'}))
};
const log = value => host.log(typeof value === 'string' ? value : toText(value,'log'));
const unsupported = name => { throw new Error(name+' is not supported by the embedded browser'); };
const checkIab = value => { if (value !== undefined && value !== 'iab') unsupported('Browser '+value); };
const MAX_STATE = 16000;
const clipState = text => text.length > MAX_STATE ? text.slice(0,MAX_STATE)+'\\n[Accessibility tree cut: '+MAX_STATE+' of '+text.length+' characters shown. Read all of it with getAXState({emit:false}) and search it in the script]' : text;
const stateOptions = options => {
  if (!options || typeof options !== 'object' || Object.keys(options).some(key => !['disableDiffing','emit'].includes(key))) throw new Error('Invalid observation options');
  return options;
};
const bytes = base64 => {
  const chars='ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const size=base64.length*3/4-(base64.endsWith('==')?2:base64.endsWith('=')?1:0);
  const result=new Uint8Array(size); let p=0;
  for(let i=0;i<base64.length;i+=4) {
    const a=chars.indexOf(base64[i]), b=chars.indexOf(base64[i+1]);
    const c=base64[i+2]==='='?0:chars.indexOf(base64[i+2]), d=base64[i+3]==='='?0:chars.indexOf(base64[i+3]);
    if(a<0||b<0||c<0||d<0) throw new Error('Invalid screenshot data');
    const n=(a<<18)|(b<<12)|(c<<6)|d;
    if(p<size)result[p++]=(n>>16)&255; if(p<size)result[p++]=(n>>8)&255; if(p<size)result[p++]=n&255;
  }
  return result;
};
const base64 = data => {
  if(!(data instanceof Uint8Array))throw new Error('emitImage requires image bytes');
  const chars='ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'; let result='';
  for(let i=0;i<data.length;i+=3){ const n=(data[i]<<16)|((data[i+1]||0)<<8)|(data[i+2]||0); result+=chars[(n>>18)&63]+chars[(n>>12)&63]+(i+1<data.length?chars[(n>>6)&63]:'=')+(i+2<data.length?chars[n&63]:'='); }
  return result;
};
const nodeRepl = {
  write: value => host.log(typeof value==='string'?value:toText(value,'output')),
  emitImage: async value => { const data=value instanceof Uint8Array?value:value?.bytes; await call({type:'cuaEmitImage',data:base64(data)}); }
};
const clickOptions = options => {
  if (!options || typeof options !== 'object' || Object.keys(options).some(key => !['mouseButton','clickCount','key','button','count','modifiers'].includes(key))) throw new Error('Unsupported click options');
  const result={};
  if(options.button!==undefined)result.button=options.button;
  if(options.count!==undefined)result.count=options.count;
  if(options.modifiers!==undefined)result.modifiers=options.modifiers;
  if(options.mouseButton!==undefined) {
    const button={l:'left',r:'right',m:'middle',left:'left',right:'right',middle:'middle'}[options.mouseButton];
    if(!button)throw new Error('Invalid mouse button'); result.button=button;
  }
  if(options.clickCount!==undefined)result.count=options.clickCount;
  if(options.key!==undefined){
    const mods={cmd:'meta',command:'meta',meta:'meta',ctrl:'control',control:'control',alt:'alt',option:'alt',shift:'shift'};
    const keys=String(options.key).toLowerCase().split('+');
    if(keys.some(key=>!mods[key]))throw new Error('Unsupported click modifier'); result.modifiers=keys.map(key=>mods[key]);
  }
  return result;
};
const direction = value => ({u:'up',d:'down',l:'left',r:'right',up:'up',down:'down',left:'left',right:'right'})[value] || value;
const pasteOptions = options => { if(!options||typeof options!=='object'||Array.isArray(options)||Object.keys(options).some(k=>k!=='format')||!['text','md','html'].includes(options.format??'text'))throw new Error('Invalid paste options');return options.format??'text'; };
let currentTabId;
const compatibleTab = {
 get id() { const live=host.tabId(); if(live)currentTabId=live; return currentTabId; },
 ...tab,
 getAXState: async (options={}) => { if(!options || typeof options!=='object' || Object.keys(options).some(key=>!['disableDiffing','emit','full','mode'].includes(key)))throw new Error('Invalid observation options'); const state=await tab.getAXState({...(options.disableDiffing||options.full?{full:true}:{}),...(options.mode?{mode:options.mode}:{})}); if(options.emit!==false)host.log(state); return state; },
 getScreenshot: async (options={}) => { const o=stateOptions(options); if(o.disableDiffing!==undefined)throw new Error('Invalid screenshot options'); return bytes(await call({type:'cuaScreenshot',emit:o.emit!==false})); },
 getAXStateAndScreenshot: async (options={}) => { const state=await compatibleTab.getAXState(options); const screenshot=await compatibleTab.getScreenshot({emit:options.emit}); return {state,screenshot}; },
 click: async (value,options={}) => { await tab.click(value,clickOptions(options)); },
 drag: async (from,to) => { await tab.drag(from,to); },
 scroll: async (value,dir,pages) => { await tab.scroll(value,direction(dir),pages); },
 typeText: async (ref,text) => { await tab.typeText(ref,text); },
 pressKey: async (ref,key,options={}) => { if(Object.keys(options).length)unsupported('Key options'); await tab.pressKey(ref,key); },
 paste: async (ref,text,options={}) => { await call({type:'paste',ref,text,format:pasteOptions(options)}); },
 setValue: async (ref,value) => { await tab.setValue(ref,value); },
 selectText: async (ref,text,options={}) => { if(!options||typeof options!=='object'||Array.isArray(options)||Object.keys(options).some(k=>!['prefix','suffix','selectionType'].includes(k)))throw new Error('Invalid text selection options'); await call({type:'selectText',ref,text,...options}); },
 performSecondaryAction: async () => unsupported('Secondary actions'),
 goto: async url => { await tab.goto(url); }, back: async () => { await tab.back(); },
 forward: async () => { await tab.forward(); }, reload: async () => { await tab.reload(); },
 close: async () => { const id=host.tabId()||currentTabId; if(!id)throw new Error('No browser tab is selected'); await call({type:'cuaCloseTab',tabId:id}); if(currentTabId===id)currentTabId=undefined; },
 markDeliverable: async () => { await call({type:'markTab',marker:'deliverable'}); },
 markHandoff: async () => { await call({type:'markTab',marker:'handoff'}); }
};
const boundTab = id => {
  const on = operation => call({type:'cuaOnTab',tabId:id,operation});
  const stateArgs = options => { if(!options || typeof options!=='object' || Object.keys(options).some(key=>!['disableDiffing','emit','full','mode'].includes(key)))throw new Error('Invalid observation options'); return {...(options.disableDiffing||options.full?{full:true}:{}),...(options.mode?{mode:options.mode}:{})}; };
  return deepFreeze({id,
    getAXState:async (options={})=>{const state=await on({type:'observe',...stateArgs(options)});if(options.emit!==false)host.log(state);return state;},
    getScreenshot:async (options={})=>{const o=stateOptions(options);if(o.disableDiffing!==undefined)throw new Error('Invalid screenshot options');return bytes(await on({type:'cuaScreenshot',emit:o.emit!==false}));},
    getAXStateAndScreenshot:async (options={})=>{const result=parse(await on({type:'cuaObserveAndScreenshot',options:stateArgs(options),emit:options.emit!==false}));if(options.emit!==false)host.log(result.state);return {state:result.state,screenshot:bytes(result.image)};},
    click:async (value,options={})=>{await on({type:'click',target:target(value),...clickOptions(options)});},
    drag:async (from,to)=>{await on({type:'drag',from:target(from),to:target(to)});},
    scroll:async (value,dir,pages)=>{await on({type:'scroll',target:target(value),direction:direction(dir),...(pages!==undefined?{pages}:{})});},
    typeText:async (ref,text)=>{await on({type:'type',ref,text});},
    pressKey:async (ref,key,options={})=>{if(Object.keys(options).length)unsupported('Key options');await on({type:'key',ref,key});},
    paste:async (ref,text,options={})=>{await on({type:'paste',ref,text,format:pasteOptions(options)});}, setValue:async (ref,value)=>{await on({type:'setValue',ref,value});},
    selectText:async (ref,text,options={})=>{if(!options||typeof options!=='object'||Array.isArray(options)||Object.keys(options).some(k=>!['prefix','suffix','selectionType'].includes(k)))throw new Error('Invalid text selection options');await on({type:'selectText',ref,text,...options});}, performSecondaryAction:compatibleTab.performSecondaryAction,
    goto:async url=>{await on({type:'goto',url});}, back:async ()=>{await on({type:'navigate',history:'back'});},
    forward:async ()=>{await on({type:'navigate',history:'forward'});}, reload:async ()=>{await on({type:'navigate',history:'reload'});},
    setViewport:async options=>{await on({...viewportOptions(options),type:'viewport'});}, resetViewport:async ()=>{await on({type:'viewport',reset:true});},
    getViewport:async ()=>parse(await on({type:'viewport'})),
    close:async ()=>{await call({type:'cuaCloseTab',tabId:id}); if(currentTabId===id)currentTabId=undefined;}, markDeliverable:async ()=>{await on({type:'markTab',marker:'deliverable'});}, markHandoff:async ()=>{await on({type:'markTab',marker:'handoff'});}});
};
const browser = {browserId:'iab',documentation:async ()=>'Clowdy embedded browser supports space-scoped tab inventory, creation and selection. Only tabs created by this chat can be closed. Tab markers keep the tab open and do not transfer control.'};
let selectedApp;
let nextNativeRef = Math.floor(Math.random() * 1073741824) * 1048576;
const native = (name, args={}, extra={}) => call({type:'native',name,args,...extra});
const nativeInput = async (name,args) => { const result=await native(name,args); if(result.startsWith('handed control to the user:'))throw new Error(result); return result; };
const appTarget = app => {
  let ids = new Map(), selectedWindow, focusedId;
  const element = value => {
    if(typeof value==='string')return value; // legacy callers
    if(!Number.isSafeInteger(value)||!ids.has(value))throw new Error('Accessibility element is stale or missing');
    return ids.get(value);
  };
  const windowId = async () => {
    if(selectedWindow!==undefined)return selectedWindow;
    const info=parse(await native('select_app_window',{app})); selectedWindow=info.window_id; return selectedWindow;
  };
  const requireApp = () => { if(selectedApp!==app) throw new Error('Read this app before acting'); };
  const state = async (options={}) => {
    const o=stateOptions(options); const value=await native('get_app_state',{app}); selectedApp=app; ids=new Map(); focusedId=value.match(/\\[(e[0-9]+)\\][^\\n]*\\(focused\\)/)?.[1];
    const result=value.replace(/\\[(e[0-9]+)\\]/g,(_,id)=>{ if(!Number.isSafeInteger(++nextNativeRef))throw new Error('Accessibility reference limit reached'); ids.set(nextNativeRef,id); return String(nextNativeRef); });
    if(o.emit!==false)host.log(clipState(result)); return result;
  };
  const screenshot = async (options={}) => {
    const o=stateOptions(options); if(o.disableDiffing!==undefined)throw new Error('Invalid screenshot options');
    const window_id=await windowId(); await native('select_app_window',{app,window_id}); return bytes(await native('window_screenshot',{app,window_id},{returnImage:true,emit:o.emit!==false}));
  };
  return {
    getState: async (options={}) => { const value=await native('get_app_state',{...options,app}); selectedApp=app; return value; },
    getAXState: state,
    getScreenshot: screenshot,
    getAXStateAndScreenshot: async (options={}) => ({state:await state(options),screenshot:await screenshot({emit:options.emit})}),
    click: async (target,options={}) => {
      if(!options||typeof options!=='object'||Array.isArray(options))throw new Error('Invalid native click options');
      if(options.clickCount!==undefined&&(!Number.isInteger(options.clickCount)||options.clickCount<1||options.clickCount>3))throw new Error('clickCount must be an integer between 1 and 3');
      if(Array.isArray(target)) { if(target.length!==2||Object.keys(options).some(k=>!['mouseButton','clickCount','key','durationMs'].includes(k)))throw new Error('Unsupported native click options');
        if(options.durationMs!==undefined&&(!Number.isInteger(options.durationMs)||options.durationMs<0||options.durationMs>5000))throw new Error('durationMs must be an integer between 0 and 5000');
        if(options.key!==undefined&&(typeof options.key!=='string'||options.key.toLowerCase().split('+').some(k=>!['cmd','command','meta','shift','ctrl','control','alt','option'].includes(k))))throw new Error('Invalid click modifier');
        const button=options.mouseButton===undefined?undefined:({l:'left',r:'right',m:'middle',left:'left',right:'right',middle:'middle'})[options.mouseButton]; if(options.mouseButton!==undefined&&!button)throw new Error('Invalid mouse button');
        await native('window_click',{app,window_id:await windowId(),x:target[0],y:target[1],...(options.clickCount!==undefined?{click_count:options.clickCount}:{}),...(button!==undefined?{mouse_button:button}:{}),...(options.key!==undefined?{key:options.key}:{}),...(options.durationMs!==undefined?{duration_ms:options.durationMs}:{})}); return; }
      if(Object.keys(options).some(k=>!['mouseButton','clickCount'].includes(k)) || (options.mouseButton!==undefined&&!['left','l'].includes(options.mouseButton)))throw new Error('Unsupported native element click options'); requireApp(); await native('click',{element_id:element(target),...(options.clickCount!==undefined?{click_count:options.clickCount}:{})});
    },
    drag: async (from,to) => { if(!Array.isArray(from)||from.length!==2||!Array.isArray(to)||to.length!==2)throw new Error('Drag requires two screenshot coordinates'); await native('window_drag',{app,window_id:await windowId(),x:from[0],y:from[1],to_x:to[0],to_y:to[1]}); },
    scroll: async (target,dir,distance) => { const pixel=distance!==null&&typeof distance==='object'; if(!pixel&&distance!==undefined&&(!Number.isInteger(distance)||distance<1||distance>100))throw new Error('Scroll amount must be an integer between 1 and 100; scroll further with {pixels: n} and screenshot coordinates'); if(pixel&&(!Number.isInteger(distance.pixels)||distance.pixels<1||distance.pixels>100000||Object.keys(distance).some(k=>k!=='pixels')))throw new Error('pixels must be an integer between 1 and 100000'); if(typeof target==='number'){if(pixel)throw new Error('Pixel scroll requires screenshot coordinates');requireApp(); await native('scroll',{element_id:element(target),direction:direction(dir),...(distance!==undefined?{amount:distance}:{})});return;} if(!Array.isArray(target)||target.length!==2)throw new Error('Native scroll requires an element index or screenshot coordinates'); await native('window_scroll',{app,window_id:await windowId(),x:target[0],y:target[1],direction:direction(dir),...(pixel?{pixels:distance.pixels}:distance!==undefined?{amount:distance}:{})}); },
    typeText: async (text,index) => { if(typeof index==='string' && /^e[0-9]+$/.test(text)) { requireApp(); return nativeInput('type_text',{element_id:text,text:index}); } requireApp(); const id=index===undefined?focusedId:element(index); if(!id)throw new Error('Read the app and focus a text field first'); await nativeInput('type_text',{element_id:id,text}); },
    pressKey: async (key,options,modifiers=[]) => { if(typeof options==='string' && /^e[0-9]+$/.test(key)) { requireApp(); return nativeInput('press_key',{element_id:key,key:options,modifiers}); } requireApp(); if(options!==undefined&&(!options||typeof options!=='object'||Array.isArray(options)||Object.keys(options).some(k=>k!=='durationMs')))throw new Error('Native key options are not supported'); if(typeof key!=='string'||!key)throw new Error('Invalid key'); if(options?.durationMs!==undefined&&(!Number.isInteger(options.durationMs)||options.durationMs<0||options.durationMs>5000))throw new Error('durationMs must be an integer between 0 and 5000'); if(!focusedId)throw new Error('Read the app and focus the target first'); const parts=String(key).split('+'); const actual=parts.pop(); if(!actual)throw new Error('Invalid key'); await nativeInput('press_key',{element_id:focusedId,key:actual,modifiers:parts,...(options?.durationMs!==undefined?{duration_ms:options.durationMs}:{})}); },
    paste: async (text,options={}) => { requireApp(); if(!focusedId)throw new Error('Read the app and focus the target first'); await nativeInput('paste',{element_id:focusedId,text,format:pasteOptions(options)}); },
    selectText: async (index,text,options={}) => { requireApp(); if(Object.keys(options).some(k=>!['prefix','suffix','selectionType'].includes(k)))throw new Error('Invalid text selection options'); await native('select_text_exact',{element_id:element(index),text,...(options.prefix!==undefined?{prefix:options.prefix}:{}),...(options.suffix!==undefined?{suffix:options.suffix}:{}),...(options.selectionType!==undefined?{selection_type:options.selectionType}:{})}); },
    setValue: async (index,value) => { requireApp(); await native('set_value',{element_id:element(index),value}); },
    performSecondaryAction: async (index,action) => { requireApp(); await native('secondary_action',{element_id:element(index),action}); },
    activate: async () => { const result=await native('activate_app',{app}); selectedWindow=undefined; host.log(result); return result; },
    screenshot: (options={}) => { if(selectedApp!==app) throw new Error('Read this app before capture'); if(Object.keys(options).some(key=>key!=='window')) throw new Error('Screenshot accepts only a window index'); return native('screenshot',{app,...(options.window === undefined ? {} : {window:options.window})}); }
  };
};
const cua = {
 getBrowser: async (options={}) => { if(Object.keys(options).some(key=>!['id','url'].includes(key)))unsupported('Browser selection'); checkIab(options.id); await call({type:'cuaBrowserAvailable',...(options.url!==undefined?{url:options.url}:{})}); return browser; },
 listBrowsers: async (options={}) => { if(Object.keys(options).some(key=>key!=='emit'))throw new Error('Invalid browser options'); const value=parse(await call({type:'cuaListBrowsers'})); if(options.emit!==false)host.log(toText(value,'browsers')); return value; },
 listTabs: async (options={}) => { if(!options||typeof options!=='object'||Object.keys(options).some(key=>!['browser','emit'].includes(key)))throw new Error('Invalid tab inventory options');checkIab(options.browser); const value=parse(await call({type:'cuaListTabs'}));if(options.emit!==false)host.log(toText(value,'tabs'));return value; },
 createBrowserTab: async (browserId,url,options={}) => { if(browserId!=='iab')unsupported('Browser '+browserId); if(url!==undefined&&(typeof url!=='string'||!url))throw new Error('Invalid browser tab URL'); if(!options||typeof options!=='object'||Array.isArray(options)||Object.keys(options).some(key=>key!=='visible')||(options.visible!==undefined&&options.visible!==true))unsupported('Browser tab options'); const result=parse(await call({type:'cuaCreateAndObserve',url})); currentTabId=result.id; host.log(result.state); return boundTab(result.id); },
 getState: async (options={}) => { let apps=[],browsers=[],tabs=[]; const errors=[]; try { apps=await cua.listApps({emit:false}); } catch(error){ errors.push('App inventory: '+String(error)); } try { browsers=await cua.listBrowsers({emit:false}); tabs=await cua.listTabs({emit:false}); } catch(error){ errors.push('Browser inventory: '+String(error)); } const value={apps,browsers:browsers.map(x=>({...x,tabs})),...(errors.length?{errors}:{})}; if(options.emit!==false)host.log(toText(value,'state')); return value; },
 getTab: async (reference,options={}) => { if(Object.keys(options).some(key=>key!=='browser'))throw new Error('Invalid browser options'); checkIab(options.browser); if(reference!==undefined){ const result=parse(await call({type:'cuaBindAndObserve',reference})); currentTabId=result.id; host.log(result.state); return boundTab(result.id); } return compatibleTab; },
 computer: {target:'mac'},
 launchApp: async (app,options={}) => { if(typeof app!=='string'||!app.trim())throw new Error('Expected an installed macOS app name or bundle ID'); if(!options||typeof options!=='object'||Array.isArray(options)||Object.keys(options).some(key=>key!=='waitSeconds'))throw new Error('Invalid launch options'); const result=await native('launch_app',{app,...(options.waitSeconds!==undefined?{wait_seconds:options.waitSeconds}:{})}); host.log(result); return result; },
 listApps: async (options={}) => { if(Object.keys(options).some(key=>key!=='emit'))throw new Error('Invalid app inventory options'); const value=parse(await native('list_apps_structured')); if(options.emit!==false)host.log(toText(value,'apps')); return value; },
 getApp: async app => { if(typeof app!=='string'||!app)throw new Error('Expected a macOS app name, bundle ID or path'); const value=appTarget(app); try { await value.getAXState(); } catch(error) { host.log('Accessibility observation unavailable: '+String(error)); } return value; }
};

const refuse = name => defineProperty(globalThis,name,{get:()=>{throw new Error(name+' is unavailable')},set:()=>{throw new Error(name+' is unavailable')},configurable:false});
refuse('eval'); refuse('Function');
const construct = function(){throw new Error('Dynamic code is unavailable')};
for (const prototype of [getPrototypeOf(function(){}),getPrototypeOf(async function(){}),getPrototypeOf(function*(){}),getPrototypeOf(async function*(){})]) defineProperty(prototype,'constructor',{value:construct,writable:false,configurable:false});
freeze(Math); freeze(JSON); deepFreeze(tab); deepFreeze(compatibleTab); deepFreeze(browser);
for (const [name,value] of [['tab',tab],['cua',deepFreeze(cua)],['log',freeze(log)],['nodeRepl',deepFreeze(nodeRepl)]]) defineProperty(globalThis,name,{get:()=>value,configurable:false});
return body => then.call(body(), value => toText(value,'result'));
}`;

interface ComputerSession {
    sandbox: Promise<SandboxRun>;
    localAttachments: Map<string, { url: string; generation: number }>;
    blankTabs: Set<string>;
    busy: boolean;
    idle?: ReturnType<typeof setTimeout>;
    closing?: boolean;
}

const sessions = new WeakMap<BrowserBroker, Map<string, ComputerSession>>();
const COMPUTER_IDLE_MS = 30 * 60 * 1000;
const COMPUTER_MAX_SESSIONS = 8;

function computerSession(
    broker: BrowserBroker,
    chatId: string,
    idleMs: number,
    maxSessions: number
): { entry: ComputerSession; release: () => void } {
    let chats = sessions.get(broker);
    if (!chats) {
        sessions.set(broker, (chats = new Map()));
        const table = chats;
        broker.onStop(() => {
            sessions.delete(broker);
            for (const entry of table.values()) {
                clearTimeout(entry.idle);
                entry.closing = true;
                void entry.sandbox.then(
                    sandbox => {
                        if (sandbox.disposed) return;
                        if (entry.busy) sandbox.stop(new Error('Computer daemon stopped'));
                        else sandbox.dispose();
                    },
                    () => {}
                );
            }
            table.clear();
        });
    }
    let entry = chats.get(chatId);
    if (entry?.busy) throw new Error('Computer call is already running');
    if (!entry) {
        if (chats.size >= maxSessions) {
            throw new Error('Too many computer sessions are active; try again after a session expires');
        }
        entry = {
            busy: false,
            localAttachments: new Map(),
            blankTabs: new Set(),
            sandbox: createEngine(SANDBOX_LIMITS.heapBytes).then(
                engine =>
                    new SandboxRun(engine, {
                        limits: SANDBOX_LIMITS,
                        wording: { subject: 'computer script', waitsFor: 'the computer', calls: 'computer action' },
                        persistent: true,
                    })
            ),
        };
        chats.set(chatId, entry);
    }
    entry.busy = true;
    clearTimeout(entry.idle);
    const current = entry;
    const table = chats;
    return {
        entry: current,
        release: () => {
            current.busy = false;
            void current.sandbox.then(
                sandbox => {
                    if (current.closing) {
                        if (!sandbox.disposed) sandbox.dispose();
                        return;
                    }
                    if (current.busy || table.get(chatId) !== current) return;
                    if (sandbox.disposed) {
                        if (table.get(chatId) === current) table.delete(chatId);
                        return;
                    }
                    current.idle = setTimeout(() => {
                        if (!current.busy && table.get(chatId) === current) {
                            table.delete(chatId);
                            sandbox.dispose();
                        }
                    }, idleMs);
                    current.idle.unref();
                },
                () => {
                    if (table.get(chatId) === current) table.delete(chatId);
                }
            );
        },
    };
}

function output(parts: string[], preserveLast = false): string {
    const text = parts.filter(Boolean).join('\n');
    const notice = '\n[Output truncated at 24000 characters]';
    if (text.length <= 24_000) return text;
    const tail = preserveLast ? parts.at(-1) : '';
    if (!tail) return cut(text, 24_000 - notice.length) + notice;
    const kept = cut(tail, 12_000);
    const prefix = parts.slice(0, -1).filter(Boolean).join('\n');
    return cut(prefix, 24_000 - notice.length - kept.length - 1) + notice + '\n' + kept;
}

/** What a native answer means when the app has no window on this desktop: the helper sees only windows that are on screen. */
function windowHint(text: string): string {
    return /\bwindows=0\b|select one current app window/.test(text)
        ? `${text}\nThe app has no window on this desktop: it may be on another desktop (Space), minimized or hidden. Call app.activate() to bring it forward, which can switch the user's desktop, or ask the user to bring it here, then read it again`
        : text;
}

/** What a call did, in the few words the stream draws an icon for: `navigate`, `click`, `drag`, `type`, `scroll`, `hover`, `select`, `app`, `read`, `wait`. */
export type BrowserOperation =
    | 'navigate'
    | 'click'
    | 'drag'
    | 'type'
    | 'scroll'
    | 'hover'
    | 'select'
    | 'app'
    | 'read'
    | 'wait';

const BROWSER_OPERATIONS: Partial<Record<BrowserAction['type'], BrowserOperation>> = {
    open: 'navigate',
    navigate: 'navigate',
    click: 'click',
    hover: 'hover',
    drag: 'drag',
    type: 'type',
    paste: 'type',
    key: 'type',
    setValue: 'type',
    selectText: 'type',
    select: 'select',
    scroll: 'scroll',
    observe: 'read',
    find: 'read',
    logs: 'read',
    screenshot: 'read',
};

const NATIVE_OPERATIONS: Record<string, BrowserOperation> = {
    click: 'click',
    window_click: 'click',
    secondary_action: 'click',
    window_drag: 'drag',
    scroll: 'scroll',
    window_scroll: 'scroll',
    type_text: 'type',
    press_key: 'type',
    paste: 'type',
    set_value: 'type',
    select_text_exact: 'type',
    launch_app: 'app',
    activate_app: 'app',
    list_apps: 'read',
    list_apps_structured: 'read',
    get_app_state: 'read',
    screenshot: 'read',
    window_screenshot: 'read',
    list_app_windows: 'read',
    select_app_window: 'read',
};

export interface BrowserReplResult {
    text: string;
    /** What the script returned and logged, without the guide that the first call of a run carries: what the chat shows as the call's output. */
    display: string;
    image?: BrowserImage;
    images?: BrowserImage[];
    uiImage?: BrowserImage;
    /** The distinct things the call did, in the order it first did them. */
    operations: BrowserOperation[];
    /** True when the script invoked an embedded browser action rather than only native macOS app controls. */
    usedBrowser: boolean;
    /** The page the call opened last, when it opened one: where the chat offers to open the site, and the desktop tab it is in when the desktop named it. */
    navigation?: { url: string; title: string; tabId?: string; browserHost?: 'hosted' };
}

/** Preserves partial operations and whether the embedded browser was touched when a script throws. */
export class BrowserReplError extends Error {
    constructor(
        message: string,
        readonly operations: BrowserOperation[],
        readonly usedBrowser: boolean
    ) {
        super(message);
    }
}

/** The sandbox actions that never touch the built-in browser: what `computer_js` keeps when the browser is turned off. */
const BROWSER_FREE_ACTIONS = new Set(['cuaEmitImage', 'native', 'wait']);

/** Authorize every document whose content an action could expose, never an opaque or embedded file document. */
export async function approveBrowserContext(
    context: BrowserContext,
    authorize: (origin: string) => Promise<boolean>,
    selectedFileGeneration?: string
): Promise<boolean> {
    const parsed = browserContextSchema.safeParse(context);
    if (!parsed.success || !parsed.data.complete) return false;
    const { top, frames } = parsed.data;
    if (top.kind === 'opaque' || (top.kind === 'local-file' && top.generation !== selectedFileGeneration)) return false;
    if (frames.some(frame => frame.kind !== 'site')) return false;
    const sites = new Set<string>();
    if (top.kind === 'site') sites.add(top.origin);
    for (const frame of frames) if (frame.kind === 'site') sites.add(frame.origin);
    for (const origin of sites) if (!(await authorize(origin))) return false;
    return true;
}

/** Per-run state: the broker remains the authority for lease ownership. */
export class BrowserRepl {
    private leaseId?: string;
    private attachedTarget = false;
    private admissionFailed = false;
    private admissionChosen = false;
    private admissionCheck?: (signal: AbortSignal) => Promise<void>;
    private manual = false;
    private computerManual = false;
    private busy = false;
    private currentUrl?: string;
    private currentTabId?: string;
    private localAttachment?: { url: string; generation: number; leaseId: string };
    private currentGeneration?: number;
    private locationUnknown = false;
    constructor(
        private readonly broker: BrowserBroker,
        private readonly owner: BrowserOwner,
        private readonly approveSite: (origin: string, signal: AbortSignal) => Promise<boolean> = async () => false,
        private readonly computerIdleMs = COMPUTER_IDLE_MS,
        private readonly computerMaxSessions = COMPUTER_MAX_SESSIONS,
        /** Read at every call: the switch of Settings → Browser can change while a chat keeps its tools. */
        private readonly browserEnabled: () => boolean = () => true,
        private readonly admission?: HostedAdmission
    ) {}

    async execute(
        code: string,
        signal: AbortSignal,
        callTitle?: string,
        persistent = false,
        computerSkillAvailable = false
    ): Promise<BrowserReplResult> {
        if (Buffer.byteLength(code, 'utf8') > 32 * 1024) throw new Error('Browser script exceeds 32 KiB');
        if (signal.aborted) throw new Error('Browser call was cancelled');
        if (this.busy) throw new Error('Browser call is already running');
        this.busy = true;
        const started = Date.now();
        let session: ReturnType<typeof computerSession> | undefined;
        let sandbox: SandboxRun;
        try {
            session = persistent
                ? computerSession(this.broker, this.owner.chatId, this.computerIdleMs, this.computerMaxSessions)
                : undefined;
            sandbox = session
                ? await session.entry.sandbox
                : new SandboxRun(await createEngine(SANDBOX_LIMITS.heapBytes), {
                      limits: SANDBOX_LIMITS,
                      wording: { subject: 'browser script', waitsFor: 'the browser', calls: 'browser action' },
                  });
        } catch (error) {
            session?.release();
            this.busy = false;
            throw error;
        }
        if (session?.entry.closing) {
            if (!sandbox.disposed) sandbox.dispose();
            session.release();
            this.busy = false;
            throw new Error('Computer daemon stopped');
        }
        if (signal.aborted) {
            if (!session) sandbox.dispose();
            session?.release();
            this.busy = false;
            throw new Error('Browser call was cancelled');
        }
        let count = 0;
        let browserActionCompleted = false;
        let acted = false;
        let observed = false;
        let suppressAutomaticCapture = false;
        let handedOff = false;
        let handoffText = '';
        let timedOut = false;
        let usedBrowser = false;
        const operations: BrowserOperation[] = [];
        let navigation: BrowserReplResult['navigation'];
        const note = (operation: BrowserOperation | undefined) => {
            if (operation && !operations.includes(operation) && operations.length < 10) operations.push(operation);
        };
        let leaseStop: string | undefined;
        const browserOn = this.browserEnabled();
        const manual =
            (persistent ? this.computerManual : this.manual) || computerSkillAvailable
                ? ''
                : persistent
                  ? `Computer JavaScript on macOS:
Use await cua.listApps() to discover applications, then let app = await cua.getApp('Finder'). Call await app.getAXState() for numbered elements, or await app.getScreenshot() for window screenshot bytes even when accessibility is unavailable. Click an index with app.click(index), or click a screenshot pixel with app.click([x,y]); use app.drag([x1,y1],[x2,y2]) and app.scroll([x,y], direction, distance) for coordinate input. Capture the current window before coordinate input; it must remain unchanged and frontmost. app.typeText(text, index?) and app.pressKey(key) require a verified focused element or index. Re-read after a stale-reference error and verify unconfirmed input. Open an installed app with await cua.launchApp(name, {waitSeconds?}) and bring a running one forward with await app.activate(); activating can switch the user's desktop, and the user's app policy can refuse either.

Use nodeRepl.write(value) for text and await nodeRepl.emitImage(bytes) to emit a screenshot explicitly. Right and middle native clicks and pixel scrolling require screenshot coordinates.${
                        browserOn
                            ? ` The embedded browser can list tabs in the current space, create blank or URL tabs, and select tabs by ID or unique URL. Blank tabs are metadata-only until they navigate to an approved URL. Only tabs created by this chat can be closed; tab markers do not transfer control.`
                            : ''
                    }${
                        browserOn
                            ? `

The embedded browser facade is available as await cua.getTab() and uses Clowdy site approvals.

${MANUAL.replace(
    'Each call runs in a fresh sandbox: variables do not persist.',
    'Bindings persist across calls in this chat until 30 minutes idle. A failed call keeps them, a timeout or cancellation resets them, and a top-level let or const can be declared again.'
)
    .replaceAll('return await ', 'await ')
    .replace('return a value or use log(value)', 'leave a final expression or use log(value)')
    .replace(
        ' A successful navigation or input normally gets an automatic accessibility diff if no later observation was made.',
        ''
    )}`
                            : ''
                    }`
                  : MANUAL;
        if (persistent) this.computerManual = true;
        else this.manual = true;
        const images: BrowserImage[] = [];
        let imageBytes = 0;
        const pushImage = (next: BrowserImage, deduplicate = false) => {
            if (deduplicate && images.some(item => item.mimeType === next.mimeType && item.data === next.data)) return;
            const size = Buffer.byteLength(next.data, 'base64');
            if (images.length >= MAX_ATTACHMENTS_PER_MESSAGE || imageBytes + size > 8 * 1024 * 1024)
                throw new Error('Too many or oversized screenshots in one browser call');
            images.push(next);
            imageBytes += size;
        };
        const releaseCurrentLease = () => {
            if (this.leaseId && this.broker.valid(this.owner, this.leaseId))
                this.broker.release(this.owner, this.leaseId);
            this.leaseId = undefined;
            this.currentTabId = undefined;
            this.currentUrl = undefined;
            this.currentGeneration = undefined;
            this.localAttachment = undefined;
            this.locationUnknown = false;
        };
        let uiImage: BrowserImage | undefined;
        let logs = '';
        let refused = false;
        let refusal = 'Site access was denied';
        const allowed = new Set<string>();
        const approve = async (value: string, actionSignal: AbortSignal, generation?: number) => {
            let url: URL;
            try {
                url = new URL(value);
            } catch {
                refused = true;
                throw new Error('Site access was denied');
            }
            if (
                url.protocol === 'file:' &&
                this.localAttachment?.url === value &&
                this.localAttachment.generation === generation &&
                this.localAttachment.leaseId === this.leaseId
            )
                return;
            if (url.protocol !== 'http:' && url.protocol !== 'https:') {
                refused = true;
                throw new Error('Site access was denied');
            }
            if (allowed.has(url.origin)) return;
            let accepted = false;
            try {
                accepted = await this.approveSite(url.origin, actionSignal);
            } catch {
                /* Refuse when the prompt fails. */
            }
            if (!accepted || actionSignal.aborted) {
                refused = true;
                throw new Error('Site access was denied');
            }
            allowed.add(url.origin);
        };
        const browserTabs = async (actionSignal: AbortSignal) => {
            let value: unknown;
            try {
                value = JSON.parse(await this.broker.tabs(this.owner, actionSignal));
            } catch {
                throw new Error('Browser tab inventory is unavailable');
            }
            const parsed = browserTabInventorySchema.safeParse(value);
            if (!parsed.success) throw new Error('Browser tab inventory is invalid');
            return parsed.data;
        };
        let queue: Promise<void> = Promise.resolve();
        const controller = new AbortController();
        const stop = () => {
            sandbox.stop(new Error('Browser call was cancelled'));
            controller.abort();
        };
        const timer = setTimeout(
            () => {
                timedOut = true;
                sandbox.stop(new Error('Browser call timed out'));
                controller.abort();
            },
            Math.max(0, 45_000 - (Date.now() - started))
        );
        signal.addEventListener('abort', stop, { once: true });
        const unwatch = this.broker.watch(this.owner, reason => {
            if (!handedOff) {
                leaseStop = reason;
                sandbox.stop(new Error(reason));
                controller.abort();
            }
        });
        const action = async (
            raw: Record<string, unknown>,
            actionSignal: AbortSignal,
            historyOnly = false
        ): Promise<string> => {
            if (handedOff) throw new Error('Browser control was handed to the user');
            // Native apps, screenshots of them and a plain delay do not need the browser; every other action does.
            if (!BROWSER_FREE_ACTIONS.has(raw.type as string)) {
                if (!this.browserEnabled()) throw new Error(BROWSER_DISABLED_MESSAGE);
                usedBrowser = true;
                if (this.admission && !this.admissionChosen && raw.type !== 'goto' && raw.type !== 'attachSelected')
                    throw new Error('Choose a browser target with goto or attachSelected first');
                if (this.admissionFailed) throw new Error('Browser admission is unavailable');
                await this.admissionCheck?.(actionSignal);
                if (this.leaseId && !this.broker.valid(this.owner, this.leaseId)) this.leaseId = undefined;
                if (!this.leaseId) {
                    if (this.attachedTarget) throw new Error('Browser attachment is unavailable');
                    const opening = this.broker.selectedAttachedOpening(this.owner);
                    if (opening) {
                        this.attachedTarget = true;
                        try {
                            await approve(opening.result.url, actionSignal, opening.result.generation);
                            if (!this.broker.publishApproved(this.owner, opening.leaseId, opening.actionId))
                                throw new Error('Browser attachment is unavailable');
                            this.leaseId = opening.leaseId;
                            this.currentUrl = opening.result.url;
                            this.currentTabId = opening.result.tabId;
                            this.currentGeneration = opening.result.generation;
                        } catch (error) {
                            this.broker.discardResult(this.owner, opening.leaseId, opening.actionId);
                            if (this.broker.canAct(this.owner, opening.leaseId))
                                this.broker.release(this.owner, opening.leaseId);
                            throw error;
                        }
                    }
                }
                if (
                    this.attachedTarget &&
                    [
                        'cuaListTabs',
                        'cuaBindTab',
                        'cuaCloseTab',
                        'cuaSwitchTab',
                        'cuaCreateTab',
                        'cuaCreateOpen',
                        'cuaSelectOpen',
                        'attachSelected',
                        'resume',
                    ].includes(raw.type as string)
                )
                    throw new Error('unsupported');
            }
            if (raw.type === 'cuaEmitImage') {
                if (
                    typeof raw.data !== 'string' ||
                    raw.data.length > 4 * 1024 * 1024 ||
                    !/^[A-Za-z0-9+/]*={0,2}$/.test(raw.data)
                )
                    throw new Error('Invalid image data');
                const data = Buffer.from(raw.data, 'base64');
                const mimeType = data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
                    ? 'image/png'
                    : data[0] === 255 && data[1] === 216
                      ? 'image/jpeg'
                      : undefined;
                if (!mimeType) throw new Error('Unsupported image data');
                pushImage({ mimeType, data: raw.data }, true);
                return '';
            }
            if (raw.type === 'cuaBrowserAvailable' || raw.type === 'cuaListBrowsers') {
                if (!this.broker.connected && !this.attachedTarget && !this.admissionCheck)
                    throw new Error('Browser desktop is unavailable');
                if (raw.type === 'cuaBrowserAvailable' && raw.url !== undefined) {
                    if (typeof raw.url !== 'string') throw new Error('Invalid browser URL');
                    await approve(raw.url, actionSignal);
                    if (!this.leaseId || !this.broker.valid(this.owner, this.leaseId))
                        await action({ type: 'resume' }, actionSignal);
                    if (this.currentUrl !== raw.url) throw new Error('No controlled tab matches that URL');
                }
                return raw.type === 'cuaListBrowsers'
                    ? JSON.stringify([{ id: 'iab', name: 'Clowdy', type: 'iab' }])
                    : '';
            }
            if (raw.type === 'cuaOnTab') {
                if (
                    typeof raw.tabId !== 'string' ||
                    !raw.tabId ||
                    typeof raw.operation !== 'object' ||
                    raw.operation === null ||
                    Array.isArray(raw.operation)
                )
                    throw new Error('Invalid tab operation');
                const operation = raw.operation as Record<string, unknown>;
                const allowed = [
                    'observe',
                    'cuaScreenshot',
                    'cuaObserveAndScreenshot',
                    'click',
                    'drag',
                    'scroll',
                    'type',
                    'key',
                    'paste',
                    'markTab',
                    'setValue',
                    'selectText',
                    'viewport',
                    'goto',
                    'navigate',
                ];
                if (typeof operation.type !== 'string' || !allowed.includes(operation.type))
                    throw new Error('Invalid tab operation');
                await action({ type: 'cuaSwitchTab', tabId: raw.tabId }, actionSignal);
                if (session?.entry.blankTabs.has(raw.tabId) && operation.type === 'markTab') {
                    if (
                        Object.keys(operation).some(key => key !== 'type' && key !== 'marker') ||
                        (operation.marker !== 'deliverable' && operation.marker !== 'handoff')
                    )
                        throw new Error('Invalid tab marker');
                    await this.broker.markBlankTab(this.owner, raw.tabId, operation.marker, actionSignal);
                    suppressAutomaticCapture = true;
                    return '';
                }
                if (
                    session?.entry.blankTabs.has(raw.tabId) &&
                    operation.type !== 'goto' &&
                    operation.type !== 'markTab'
                )
                    throw new Error('Blank tabs expose no content; navigate to an approved URL first');
                return action(operation, actionSignal);
            }
            if (raw.type === 'cuaObserveAndScreenshot') {
                if (typeof raw.options !== 'object' || raw.options === null || Array.isArray(raw.options))
                    throw new Error('Invalid observation options');
                const state = await action(
                    { ...(raw.options as Record<string, unknown>), type: 'observe' },
                    actionSignal
                );
                const data = await action({ type: 'cuaScreenshot', emit: raw.emit !== false }, actionSignal);
                return JSON.stringify({ state, image: data });
            }
            if (raw.type === 'cuaBindAndObserve' || raw.type === 'cuaCreateAndObserve') {
                const create = raw.type === 'cuaCreateAndObserve';
                const id = await action(
                    create ? { type: 'cuaCreateTab', url: raw.url } : { type: 'cuaBindTab', reference: raw.reference },
                    actionSignal
                );
                const state = session?.entry.blankTabs.has(id)
                    ? 'Blank tab is ready. Navigate to an approved URL before reading or interacting with it.'
                    : await action({ type: 'cuaInitialObservation', created: create }, actionSignal);
                return JSON.stringify({ id, state });
            }
            if (raw.type === 'cuaListTabs') {
                const tabs: Array<{ id: string; browserId: string; url?: string; title?: string }> = [];
                for (const tab of await browserTabs(actionSignal)) {
                    if (tab.url) await approve(tab.url, actionSignal);
                    const { ownedBlank: _ownedBlank, ...publicTab } = tab;
                    tabs.push({ ...publicTab, browserId: 'iab' });
                }
                return JSON.stringify(tabs);
            }
            if (raw.type === 'cuaBindTab') {
                const reference = raw.reference;
                if (
                    typeof reference !== 'string' &&
                    (typeof reference !== 'object' ||
                        reference === null ||
                        Array.isArray(reference) ||
                        Object.keys(reference).length !== 1 ||
                        typeof (reference as Record<string, unknown>).url !== 'string')
                )
                    throw new Error('Only the controlled tab ID or URL is supported');
                if (typeof reference !== 'string') {
                    const requested = (reference as { url: string }).url;
                    const url = URL.parse(requested);
                    if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:'))
                        throw new Error('Selecting tabs by URL requires an HTTP or HTTPS URL');
                    await approve(url.href, actionSignal);
                }
                const matches = (await browserTabs(actionSignal)).filter(tab =>
                    typeof reference === 'string'
                        ? tab.id === reference
                        : tab.url === (reference as { url: string }).url
                );
                if (matches.length !== 1)
                    throw new Error(matches.length ? 'Tab reference is ambiguous' : 'No tab matches that reference');
                await action({ type: 'cuaSwitchTab', tabId: matches[0].id }, actionSignal);
                return matches[0].id;
            }
            if (raw.type === 'cuaCloseTab') {
                if (typeof raw.tabId !== 'string' || !raw.tabId) throw new Error('Invalid tab ID');
                if (this.currentTabId === raw.tabId) releaseCurrentLease();
                await this.broker.closeTab(this.owner, raw.tabId, actionSignal);
                session?.entry.localAttachments.delete(raw.tabId);
                session?.entry.blankTabs.delete(raw.tabId);
                return '';
            }
            if (raw.type === 'cuaSwitchTab') {
                if (typeof raw.tabId !== 'string' || !raw.tabId) throw new Error('Invalid tab ID');
                if (this.leaseId && this.broker.valid(this.owner, this.leaseId) && this.currentTabId === raw.tabId)
                    return '';
                const match = (await browserTabs(actionSignal)).find(tab => tab.id === raw.tabId);
                if (!match) throw new Error('Browser tab is unavailable');
                if (match.ownedBlank) session?.entry.blankTabs.add(raw.tabId);
                else if (match.url) session?.entry.blankTabs.delete(raw.tabId);
                const saved = session?.entry.localAttachments.get(raw.tabId);
                const url = match.url ?? saved?.url;
                const blank = !url && match.ownedBlank === true;
                if (!url && !blank) throw new Error('This tab requires an explicit selected-file attachment');
                if (match.url) await approve(match.url, actionSignal);
                releaseCurrentLease();
                if (blank) {
                    this.currentTabId = raw.tabId;
                    return '';
                }
                await action({ type: 'cuaSelectOpen', tabId: raw.tabId, url }, actionSignal);
                return '';
            }
            if (raw.type === 'cuaCreateTab') {
                releaseCurrentLease();
                const blank = raw.url === undefined;
                await action(
                    { type: 'cuaCreateOpen', url: blank ? 'https://example.com/' : raw.url, blank },
                    actionSignal
                );
                if (!this.currentTabId) throw new Error('Desktop did not provide a tab ID');
                return this.currentTabId;
            }
            if (raw.type === 'cuaInitialObservation') {
                try {
                    return await action({ type: 'observe' }, actionSignal);
                } catch (error) {
                    if (
                        refused ||
                        actionSignal.aborted ||
                        controller.signal.aborted ||
                        sandbox.stopped ||
                        (error instanceof Error &&
                            (error.message === BROWSER_ERROR.paused || error.message === BROWSER_ERROR.tabHidden))
                    )
                        throw error;
                    // The page was already created. Do not retry or publish an unverified automatic capture.
                    acted = false;
                    observed = true;
                    suppressAutomaticCapture = true;
                    return `Tab ${raw.created ? 'created' : 'selected'}, but its initial accessibility observation failed. The tab remains open; use its ID to recover, and navigate to the approved URL again before further actions if necessary.`;
                }
            }
            if (raw.type === 'native') {
                if (!persistent) throw new Error('Native computer actions require the computer CLI');
                const names = [
                    'list_apps',
                    'list_apps_structured',
                    'get_app_state',
                    'click',
                    'type_text',
                    'press_key',
                    'paste',
                    'scroll',
                    'screenshot',
                    'list_app_windows',
                    'select_app_window',
                    'window_screenshot',
                    'window_click',
                    'window_drag',
                    'window_scroll',
                    'set_value',
                    'select_text_exact',
                    'secondary_action',
                    'launch_app',
                    'activate_app',
                ] as const;
                if (
                    typeof raw.name !== 'string' ||
                    !names.some(name => name === raw.name) ||
                    typeof raw.args !== 'object' ||
                    raw.args === null
                )
                    throw new Error('Invalid native computer action');
                if (raw.name === 'screenshot') {
                    const args = raw.args as Record<string, unknown>;
                    if (
                        Object.keys(args).some(key => key !== 'app' && key !== 'window') ||
                        typeof args.app !== 'string' ||
                        (args.window !== undefined && (!Number.isInteger(args.window) || (args.window as number) < 0))
                    )
                        throw new Error('Invalid screenshot target');
                }
                if (raw.name === 'launch_app' || raw.name === 'activate_app') {
                    const args = raw.args as Record<string, unknown>;
                    if (
                        Object.keys(args).some(
                            key => key !== 'app' && !(raw.name === 'launch_app' && key === 'wait_seconds')
                        ) ||
                        typeof args.app !== 'string' ||
                        !args.app.trim() ||
                        args.app.length > 1024 ||
                        (args.wait_seconds !== undefined &&
                            (typeof args.wait_seconds !== 'number' ||
                                !(args.wait_seconds >= 0 && args.wait_seconds <= 30)))
                    )
                        throw new Error('Invalid app request');
                }
                if (raw.name === 'get_app_state') {
                    const args = raw.args as Record<string, unknown>;
                    if (args.window !== undefined && (!Number.isInteger(args.window) || (args.window as number) < 0))
                        throw new Error('Window must be a nonnegative index');
                }
                note(NATIVE_OPERATIONS[raw.name]);
                const response = await this.broker.native(
                    this.owner,
                    raw.name as (typeof names)[number],
                    JSON.stringify(raw.args),
                    actionSignal
                );
                const result = JSON.parse(response) as {
                    isError?: boolean;
                    content?: { type: string; text?: string; mimeType?: string; data?: string }[];
                };
                const text = (result.content ?? [])
                    .filter(item => item.type === 'text')
                    .map(item => item.text ?? '')
                    .join('\n');
                if (result.isError) throw new Error(windowHint(text) || 'Native computer action failed');
                const capture = result.content?.find(item => item.type === 'image');
                if (
                    capture &&
                    (capture.mimeType === 'image/png' || capture.mimeType === 'image/jpeg') &&
                    capture.data
                ) {
                    if (raw.emit !== false) pushImage({ mimeType: capture.mimeType, data: capture.data });
                    if (raw.returnImage === true) return capture.data;
                }
                if (raw.returnImage === true) throw new Error('Native screenshot was unavailable');
                return windowHint(text);
            }
            if (raw.type === 'wait') {
                note('wait');
                if (typeof raw.ms !== 'number' || !Number.isFinite(raw.ms) || raw.ms < 0 || raw.ms > 10_000)
                    throw new Error('wait takes milliseconds from 0 to 10000');
                await new Promise<void>((resolve, reject) => {
                    const id = setTimeout(() => {
                        actionSignal.removeEventListener('abort', abort);
                        resolve();
                    }, raw.ms as number);
                    const abort = () => {
                        clearTimeout(id);
                        reject(new Error('Browser call was cancelled'));
                    };
                    actionSignal.addEventListener('abort', abort, { once: true });
                    if (actionSignal.aborted) abort();
                });
                return '';
            }
            const attach = raw.type === 'attachSelected';
            const create = raw.type === 'cuaCreateOpen';
            const blank = create && raw.blank === true;
            const blankId =
                this.currentTabId && session?.entry.blankTabs.has(this.currentTabId) ? this.currentTabId : undefined;
            const select = raw.type === 'cuaSelectOpen';
            const goto = raw.type === 'goto' || create;
            const resume = raw.type === 'resume';
            const cuaScreenshot = raw.type === 'cuaScreenshot';
            if (blankId && !goto && !attach && !select)
                throw new Error('Blank tabs expose no content; navigate to an approved URL first');
            const recovering = this.locationUnknown && raw.type === 'observe';
            // Recovery is an explicit read on the retained lease, never an implicit resume or input retry.
            if (
                this.locationUnknown &&
                !goto &&
                !attach &&
                !select &&
                !(raw.type === 'observe' && !historyOnly && this.leaseId && this.currentTabId)
            )
                throw new Error(
                    'Read the current page accessibility state before continuing; if unavailable, select the tab again'
                );
            if (persistent && !this.leaseId && !attach && !goto && !resume && !select)
                await action({ type: 'resume' }, actionSignal);
            // The probe is best effort: it does not bind later input to this document.
            if (this.leaseId && !goto && !attach) {
                let context: BrowserContext;
                try {
                    context = await this.broker.probe(this.owner, this.leaseId, actionSignal, callTitle);
                } catch (error) {
                    this.locationUnknown = true;
                    throw error;
                }
                if (context.top.kind === 'site') await approve(context.top.origin, actionSignal);
                else if (context.top.kind !== 'local-file' || !this.localAttachment)
                    throw new Error('Open a page before continuing');
            }
            const candidate = resume
                ? { type: 'open', url: 'https://example.com/', resume: true }
                : attach
                  ? { type: 'open', url: 'https://example.com/', attachSelected: true }
                  : select
                    ? { type: 'open', url: raw.url, tabId: raw.tabId }
                    : goto
                      ? {
                            type: this.leaseId ? 'navigate' : 'open',
                            url: raw.url,
                            ...(!this.leaseId && create ? { newTab: true, ...(blank && { blank: true }) } : {}),
                            ...(!this.leaseId && !create && blankId ? { tabId: blankId, navigateSelected: true } : {}),
                        }
                      : cuaScreenshot
                        ? { type: 'screenshot' }
                        : raw;
            const parsed = browserActionSchema.safeParse(candidate);
            if (!parsed.success) throw new Error('Invalid browser action');
            let request: BrowserAction = parsed.data;
            if (request.type !== 'open' && !this.leaseId)
                throw new Error('Open a page or attach the selected page first');
            if (!resume && !attach && !blank) note(BROWSER_OPERATIONS[request.type]);
            if (
                (request.type === 'open' &&
                    !attach &&
                    !resume &&
                    !blank &&
                    !(select && typeof raw.url === 'string' && raw.url.startsWith('file:'))) ||
                (request.type === 'navigate' && request.url !== undefined)
            ) {
                let url: URL;
                try {
                    url = new URL(request.url as string);
                } catch {
                    throw new Error('Invalid browser URL');
                }
                if (url.protocol !== 'http:' && url.protocol !== 'https:')
                    throw new Error('Browser navigation accepts only http and https URLs');
                await approve(url.href, actionSignal);
            }
            if (!goto && !this.locationUnknown && this.currentUrl && !attach)
                await approve(this.currentUrl, actionSignal, this.currentGeneration);
            let admitted: Awaited<ReturnType<HostedAdmission['select']>> | undefined;
            if (this.admission && request.type === 'open' && (attach || goto)) {
                try {
                    admitted = await this.admission.select(
                        this.owner,
                        attach ? { kind: 'attach-selected' } : { kind: 'create', url: request.url },
                        actionSignal
                    );
                } catch (error) {
                    this.admissionFailed = true;
                    throw error;
                }
                this.admissionChosen = true;
                if (admitted.kind === 'routed') this.admissionCheck = admitted.check;
                if (admitted.kind === 'hosted') {
                    this.attachedTarget = true;
                    await approve(admitted.url, actionSignal);
                    this.admissionCheck = admitted.check;
                }
            }
            if (attach) releaseCurrentLease();
            // A URL approval can outlast idle control. Open the approved URL through a fresh lease.
            if (
                goto &&
                request.type === 'navigate' &&
                request.url !== undefined &&
                this.leaseId &&
                !this.broker.valid(this.owner, this.leaseId)
            ) {
                if (this.attachedTarget) throw new Error('Browser attachment is unavailable');
                this.leaseId = undefined;
                request = { type: 'open', url: request.url };
            }
            await this.admissionCheck?.(actionSignal);
            const leaseId = this.leaseId;
            let response;
            try {
                if (request.type === 'open') {
                    response =
                        admitted?.kind === 'hosted'
                            ? await admitted.open()
                            : await this.broker.open(this.owner, request.url, actionSignal, {
                                  ...(attach && { attachSelected: true }),
                                  ...(resume && { resume: true }),
                                  ...(create && { newTab: true }),
                                  ...(blank && { blank: true }),
                                  ...(!create &&
                                      !attach &&
                                      !leaseId &&
                                      blankId && { tabId: blankId, navigateSelected: true }),
                                  ...(select && request.tabId && { tabId: request.tabId }),
                                  ...(callTitle && { callTitle }),
                              });
                    this.leaseId = response.leaseId;
                } else {
                    response = await this.broker.action(
                        this.owner,
                        leaseId!,
                        request,
                        actionSignal,
                        undefined,
                        callTitle,
                        historyOnly && navigation !== undefined && request.type === 'screenshot' ? true : undefined
                    );
                }
            } catch (error) {
                // A failed action may have navigated without returning its destination. Do not trust the old URL or
                // surface the desktop's error, which can include text from the page at the unknown destination.
                this.locationUnknown = true;
                this.localAttachment = undefined;
                const message = error instanceof Error ? error.message : '';
                throw new Error(safeBrowserError(message, request));
            }
            const result = response.result;
            try {
                if (recovering && result.tabId !== this.currentTabId)
                    throw new Error('Browser tab identity is unavailable; select the tab again');
                if (create && !result.tabId) throw new Error('Desktop did not provide a tab ID');
                if (select && result.tabId !== raw.tabId) throw new Error('Browser tab identity changed');
                if (!create && this.currentTabId && result.tabId && this.currentTabId !== result.tabId)
                    throw new Error('Browser tab identity changed');
                if (attach && result.url.startsWith('file:'))
                    this.localAttachment = { url: result.url, generation: result.generation, leaseId: this.leaseId! };
                const saved = result.tabId ? session?.entry.localAttachments.get(result.tabId) : undefined;
                if ((resume || select) && result.url.startsWith('file:') && saved) {
                    if (saved.url !== result.url || saved.generation !== result.generation)
                        throw new Error('Selected file has changed');
                    const context = await this.broker.probe(this.owner, this.leaseId!, actionSignal, callTitle);
                    if (context.top.kind !== 'local-file') throw new Error('Selected file identity is unavailable');
                    this.localAttachment = { ...saved, leaseId: this.leaseId! };
                }
                if (blank) {
                    if (result.url !== 'about:blank' || !result.tabId) throw new Error('Blank tab identity changed');
                } else await approve(result.url, actionSignal, result.generation);
                await this.admissionCheck?.(actionSignal);
                if (!this.broker.publishApproved(this.owner, this.leaseId!, response.actionId))
                    throw new Error('Browser lease is unavailable');
                if (!blank) browserActionCompleted = true;
                if (session && attach && this.localAttachment && result.tabId)
                    session.entry.localAttachments.set(result.tabId, {
                        url: this.localAttachment.url,
                        generation: this.localAttachment.generation,
                    });
                else if (session && result.tabId && (goto || (saved && result.url !== saved.url)))
                    session.entry.localAttachments.delete(result.tabId);
            } catch (error) {
                this.locationUnknown = true;
                this.broker.discardResult(this.owner, this.leaseId!, response.actionId);
                if (attach) {
                    try {
                        releaseCurrentLease();
                    } catch {
                        /* Best-effort cleanup when attaching to an unapproved selected tab is denied. */
                    }
                }
                throw error;
            }
            if (blank) {
                session?.entry.blankTabs.add(result.tabId!);
                this.currentTabId = result.tabId;
                this.currentUrl = undefined;
                this.locationUnknown = false;
                suppressAutomaticCapture = true;
                return '';
            }
            if (blankId && goto) session?.entry.blankTabs.delete(blankId);
            if (goto)
                navigation = {
                    url: result.url,
                    title: result.title,
                    ...(result.tabId && { tabId: result.tabId }),
                    ...(this.attachedTarget && { browserHost: 'hosted' as const }),
                };
            if (result.uiImage || (historyOnly && result.image)) uiImage = result.uiImage ?? result.image;
            this.currentUrl = result.url;
            this.currentTabId = result.tabId ?? this.currentTabId;
            this.currentGeneration = result.generation;
            this.locationUnknown = false;
            if (request.type === 'screenshot') {
                if (!result.image) throw new Error('Browser screenshot was unavailable');
                if (!historyOnly && (!cuaScreenshot || raw.emit !== false)) pushImage(result.image);
            }
            if (request.type === 'observe') observed = true;
            else if (
                !['screenshot', 'logs', 'find'].includes(request.type) &&
                // Reading the size changes nothing on the page; setting or resetting it does, so it is followed by a read like any other action.
                !(request.type === 'viewport' && request.width === undefined && !request.reset)
            ) {
                acted = true;
                observed = false;
            }
            if (request.type === 'handoff') {
                handedOff = true;
                handoffText =
                    [result.text, ...(result.notices ?? [])].filter(Boolean).join('\n') ||
                    'Browser control was handed to the user';
                sandbox.stop(new Error(handoffText));
            }
            if (cuaScreenshot) return result.image!.data;
            const outcome =
                result.text ??
                (request.type === 'open' || request.type === 'navigate'
                    ? `Page: ${result.title || '(untitled)'}\nURL: ${result.url}\nGeneration: ${result.generation}`
                    : ['click', 'hover', 'drag', 'type', 'key', 'setValue', 'select', 'scroll'].includes(request.type)
                      ? `${request.type} sent`
                      : '');
            return [outcome, ...(result.notices ?? [])].filter(Boolean).join('\n');
        };
        try {
            const result = await sandbox.run({
                runtime: {
                    source: persistent
                        ? RUNTIME.replace(
                              "return body => then.call(body(), value => toText(value,'result'));",
                              "return promise => then.call(promise, result => { const value=result.value; return toText(value instanceof Uint8Array ? null : value && value.screenshot instanceof Uint8Array ? {state:value.state} : value,'result'); });"
                          )
                        : RUNTIME,
                    file: 'browser-runtime.js',
                },
                argsText: 'null',
                script: {
                    source: persistent ? prepareComputerScript(code) : `(async () => {${code}\n})`,
                    file: 'browser.js',
                },
                host: define => {
                    define('tabId', () => sandbox.string(this.currentTabId ?? ''));
                    define('log', value => {
                        if (logs.length < 24_001) logs += `${sandbox.read(value).slice(0, 24_001)}\n`;
                        return undefined;
                    });
                    define('action', value => {
                        let raw: Record<string, unknown>;
                        try {
                            raw = JSON.parse(sandbox.read(value));
                        } catch {
                            return sandbox.rejectedPromise('Invalid browser action');
                        }
                        if (raw.type !== 'wait' && ++count > 200) {
                            sandbox.stop(new Error('Browser call exceeded 200 actions'));
                            return sandbox.rejectedPromise('Browser call exceeded 200 actions');
                        }
                        return sandbox.launch(s => {
                            const next = queue.then(async () => {
                                if (s.aborted || sandbox.stopped) throw new Error('Browser call was cancelled');
                                try {
                                    return await action(raw, AbortSignal.any([s, controller.signal]));
                                } catch (error) {
                                    if (refused || (error instanceof Error && error.message === BROWSER_ERROR.paused))
                                        sandbox.stop(
                                            error instanceof Error ? error : new Error('Site access was denied')
                                        );
                                    throw error;
                                }
                            });
                            queue = next.then(
                                () => undefined,
                                () => undefined
                            );
                            return next;
                        });
                    });
                },
            });
            let diff = '';
            if (acted && !observed && !handedOff && this.leaseId && !this.locationUnknown) {
                if (++count > 200) throw new Error('Browser call exceeded 200 actions');
                diff = await action({ type: 'observe' }, controller.signal);
            }
            if (
                this.leaseId &&
                browserActionCompleted &&
                !handedOff &&
                !uiImage &&
                !suppressAutomaticCapture &&
                !controller.signal.aborted &&
                count < 200
            ) {
                count++;
                try {
                    await action({ type: 'screenshot' }, controller.signal, true);
                } catch (error) {
                    if (refused || signal.aborted || controller.signal.aborted) throw error;
                    // A failed thumbnail must not turn an otherwise successful call into a failure.
                }
            }
            if (usedBrowser) await this.admissionCheck?.(controller.signal);
            const value = result === null ? '' : typeof result === 'string' ? result : JSON.stringify(result);
            const text = output([manual, value, logs.trimEnd(), diff], true);
            return {
                text,
                display: output([value, logs.trimEnd(), diff], true),
                ...(images.length > 0 && { image: images[0], images }),
                ...(uiImage && { uiImage }),
                operations,
                usedBrowser,
                ...(navigation && { navigation }),
            };
        } catch (error) {
            const fail = (msg: string) => new BrowserReplError(msg, operations, usedBrowser);
            if (usedBrowser && this.admissionCheck) {
                try {
                    await this.admissionCheck(controller.signal);
                } catch {
                    throw fail('Browser admission is unavailable');
                }
            }
            if (refused) throw fail(output([refusal, manual]));
            if (handedOff)
                return {
                    text: output([manual, handoffText, logs.trimEnd()]),
                    display: output([handoffText, logs.trimEnd()]),
                    operations,
                    usedBrowser,
                };
            let diff = '';
            if (
                !signal.aborted &&
                !controller.signal.aborted &&
                acted &&
                !observed &&
                this.leaseId &&
                !this.locationUnknown &&
                count < 200
            ) {
                try {
                    diff = await action({ type: 'observe' }, controller.signal);
                } catch {
                    if (refused) throw fail(output([refusal, manual]));
                    /* Keep the script failure when a fresh observation is unavailable. */
                }
            }
            if (usedBrowser && this.admissionCheck) {
                try {
                    await this.admissionCheck(controller.signal);
                } catch {
                    throw fail('Browser admission is unavailable');
                }
            }
            if (signal.aborted) throw fail(output([error instanceof Error ? error.message : String(error), manual]));
            const message = timedOut
                ? 'Browser call timed out'
                : (leaseStop ?? (error instanceof Error ? error.message : String(error)));
            throw fail(output([manual, message, logs.trimEnd(), diff], true));
        } finally {
            clearTimeout(timer);
            unwatch();
            controller.abort();
            signal.removeEventListener('abort', stop);
            if (this.leaseId) this.broker.clearCallTitle(this.owner, this.leaseId);
            session?.release();
            this.busy = false;
        }
    }
}
