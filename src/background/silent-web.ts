import type { BrowserProvider } from "./chatgpt-url.ts";

// Only installed in an extension-created job tab. Some page controls wait for
// requestAnimationFrame, which does not run in a hidden tab. A single timer
// drains the pending frames if Chromium has not painted. Never change visibility,
// focus or authentication state. Leave all native frame callbacks alone on show.
export function enableHiddenFrames(origin:string) {
  if (location.origin!==origin || window.top!==window || !document.hidden) return false;
  const nativeFrame=window.requestAnimationFrame, nativeCancel=window.cancelAnimationFrame;
  const scope=window as Window & {__pixelFlowFrames?:boolean};
  if (scope.__pixelFlowFrames) return true;
  scope.__pixelFlowFrames=true;
  const pending=new Map<number,FrameRequestCallback>();
  let timer=0;
  function tick() {
    if (!timer) return;
    clearTimeout(timer);
    flush();
  }
  function flush() {
    timer=0;
    if(!document.hidden) return restore();
    const now=performance.now();
    for (const id of [...pending.keys()]) {
      const fn=pending.get(id);
      if (!fn) continue;
      pending.delete(id);
      nativeCancel.call(window,id);
      try {fn(now)} catch(error) {console.error(error)}
    }
  }
  function frame(fn:FrameRequestCallback) {
    const id=nativeFrame.call(window,ts=>{pending.delete(id);fn(ts)});
    if(document.hidden && scope.__pixelFlowFrames) {
      pending.set(id,fn);
      if(!timer) timer=window.setTimeout(flush,180);
    }
    return id;
  }
  function cancel(id:number) {
    pending.delete(id);
    nativeCancel.call(window,id);
  }
  function restore() {
    if(window.requestAnimationFrame===frame) window.requestAnimationFrame=nativeFrame;
    if(window.cancelAnimationFrame===cancel) window.cancelAnimationFrame=nativeCancel;
    clearTimeout(timer);
    pending.clear();
    delete scope.__pixelFlowFrames;
    window.removeEventListener("pixel-flow-frame",tick);
    document.removeEventListener("visibilitychange",restore);
    window.removeEventListener("pagehide",restore);
  }
  window.requestAnimationFrame=frame;
  window.cancelAnimationFrame=cancel;
  window.addEventListener("pixel-flow-frame",tick);
  document.addEventListener("visibilitychange",restore);
  window.addEventListener("pagehide",restore);
  return true;
}

// The renderer can defer both animation frames and its own timers. Schedule
// adapter checks in the extension worker, leaving site timers untouched.
export function installSilentDelay() {
  const scope=globalThis as typeof globalThis & {__pixelFlowDelay?:(ms:number)=>Promise<void>};
  if (scope.__pixelFlowDelay) return;
  scope.__pixelFlowDelay=(ms:number)=>new Promise<void>(resolve=>{
    let done=false;
    const finish=()=>{
      if (done) return;
      done=true;
      clearTimeout(timer);
      if (document.hidden) window.dispatchEvent(new Event("pixel-flow-frame"));
      resolve();
    };
    const timer=setTimeout(finish,ms);
    if (document.hidden) {
      const data=globalThis as typeof globalThis & {__pixelFlowLoaded?:number;__pixelFlowCards?:number};
      void chrome.runtime.sendMessage({type:"WEB_IMG_WAIT",ms,loaded:data.__pixelFlowLoaded,cards:data.__pixelFlowCards}).then(result=>{
        if(result?.elapsed) finish();
      }).catch(()=>{ /* native timer remains armed */ });
    }
  });
}

export function validSilentWait(ms:unknown, sender:chrome.runtime.MessageSender, task?:{browserProvider?:string;tabId?:number}) {
  if (!task || sender.frameId!==0 || !task.tabId || task.tabId!==sender.tab?.id ||
      typeof ms!=="number" || !Number.isInteger(ms) || ms<50 || ms>2000) return false;
  const origin=silentOrigin(task.browserProvider);
  return !!origin && !!sender.url?.startsWith(origin+"/");
}

function silentOrigin(provider?:string) {
  return provider==="jimeng"?"https://jimeng.jianying.com":
    provider==="gemini"?"https://gemini.google.com":
    provider==="midjourney"?"https://www.midjourney.com":undefined;
}

// This runs only for owned tabs, including explicit single-file recovery.
// Never apply the compatibility helper to a personal or GPT tab.
export async function prepareSilentTab(tabId:number,provider:BrowserProvider,early=false) {
  const origin=silentOrigin(provider);
  if(!origin) return;
  const tab=await chrome.tabs.get(tabId);
  if (tab.active || !(tab.pendingUrl || tab.url)?.startsWith(origin+"/")) return;
  await chrome.scripting.executeScript({
    target:{tabId},world:"MAIN",func:enableHiddenFrames,args:[origin],injectImmediately:true
  });
  if (!early) await chrome.scripting.executeScript({
    target:{tabId},world:"ISOLATED",func:installSilentDelay,injectImmediately:true
  });
}
