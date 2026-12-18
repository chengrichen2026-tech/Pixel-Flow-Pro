// @ts-check
// Only dedicated Web-img task tabs carry these local fragments. The page
// registers its composer and lazy image observers before document_idle.
(() => {
  const workspace=new URL(location.href).searchParams.get("workspace");
  const jm=location.origin==="https://jimeng.jianying.com" && /^\/ai-tool\/(generate|home)\/?$/.test(location.pathname);
  const mj=location.origin==="https://www.midjourney.com" && location.pathname==="/imagine";
  const geminiPath = () => location.origin === "https://gemini.google.com" && /^\/app(?:\/[\w-]+)?\/?$/.test(location.pathname);
  const gemini = location.hash === "#pixel-flow-gemini" && geminiPath();
  const creating=location.hash==="#pixel-flow-create" && (mj || (jm && !workspace && location.pathname==="/ai-tool/home"));
  const reading=jm && workspace && /^\d+$/.test(workspace) && location.hash==="#pixel-flow-result-"+workspace;
  if ((!creating && !reading && !gemini) || !document.hidden || window.top!==window) return;
  let boundWorkspace=workspace;
  const chat = () => location.pathname.replace(/\/$/, "");
  let boundChat = gemini && chat() !== "/app" ? chat() : "";
  const renderKey = gemini ? "gemini" : "jimeng";
  const Native=window.IntersectionObserver;
  if (!Native) return;
  const pending=new Map();
  const sizes=new Map();
  const frames=new Map();
  const Resize=window.ResizeObserver;
  const nativeFrame=window.requestAnimationFrame, nativeCancel=window.cancelAnimationFrame;
  const hidden=Object.getOwnPropertyDescriptor(typeof Document==="undefined"?Object.getPrototypeOf(document):Document.prototype,"hidden")?.get;
  let stopped=false;
  // Only in this dedicated task page. The page schedules its first layout
  // before document_idle. Keep native callbacks as the fallback on activation.
  function frame(fn) {
    const id=nativeFrame.call(window,ts=>{frames.delete(id);fn(ts)});
    if(!stopped) frames.set(id,fn);
    return id;
  }
  function cancel(id) {
    frames.delete(id);
    nativeCancel.call(window,id);
  }
  function sizeEntry(target,rect) {
    const size=[{inlineSize:rect.width,blockSize:rect.height}];
    return {target,contentRect:rect,contentBoxSize:size,borderBoxSize:size,
      devicePixelContentBoxSize:[{inlineSize:rect.width*window.devicePixelRatio,blockSize:rect.height*window.devicePixelRatio}]};
  }
  const ResultResize=Resize && class extends Resize {
    constructor(callback) {
      super(callback);
      this.notifyResults=callback;
    }
    observe(target,options) {
      super.observe(target,options);
      if (stopped) return;
      if (!sizes.has(this)) sizes.set(this,new Map());
      sizes.get(this).set(target,"");
    }
    unobserve(target){sizes.get(this)?.delete(target);super.unobserve(target);}
    disconnect(){sizes.delete(this);super.disconnect();}
  };
  class ResultObserver extends Native {
    constructor(callback,options) {
      super((entries,observer)=>{
        for (const entry of entries) if(entry.isIntersecting) pending.get(observer)?.delete(entry.target);
        callback(entries,observer);
      },options);
      this.notifyResults=callback;
    }
    observe(target) {
      super.observe(target);
      if (stopped) return;
      if (!pending.has(this)) pending.set(this,new Set());
      pending.get(this).add(target);
    }
    unobserve(target) {
      pending.get(this)?.delete(target);
      super.unobserve(target);
    }
    disconnect() {pending.delete(this);super.disconnect();}
  }
  function restore() {
    stopped=true;
    if(window.requestAnimationFrame===frame) window.requestAnimationFrame=nativeFrame;
    if(window.cancelAnimationFrame===cancel) window.cancelAnimationFrame=nativeCancel;
    if(ResultResize && window.ResizeObserver===ResultResize) window.ResizeObserver=Resize;
    if(Reflect.get(window,"__pixelFlowFrames")===renderKey) Reflect.deleteProperty(window,"__pixelFlowFrames");
    if (renderView) {
      Reflect.deleteProperty(document,"visibilityState");
      Reflect.deleteProperty(document,"hidden");
    }
    clearInterval(timer);
    frames.clear();sizes.clear();
    if (window.IntersectionObserver===ResultObserver) window.IntersectionObserver=Native;
    pending.clear();
    window.removeEventListener("pixel-flow-frame",measure);
    if (gemini) window.removeEventListener("pixel-flow-refresh-view",refreshView);
    window.removeEventListener("pagehide",restore);
    document.removeEventListener("visibilitychange",restore);
  }
  // Acknowledge a render pass, never a send or an image result.
  function refreshView() {
    measure();
    if (!stopped) window.dispatchEvent(new Event("pixel-flow-view-refreshed"));
  }
  function measure() {
    if(stopped) return;
    if (gemini) {
      if (!geminiPath() || (boundChat && boundChat !== chat())) return restore();
      if (!boundChat && chat() !== "/app") boundChat = chat();
    }
    const current=jm ? new URL(location.href).searchParams.get("workspace") : null;
    if (creating && jm && !boundWorkspace && current && /^\d+$/.test(current)) boundWorkspace=current;
    if (!(hidden ? hidden.call(document) : document.hidden) || (jm && current!==boundWorkspace) ||
        (mj && location.pathname!=="/imagine") || (jm && !/^\/ai-tool\/(generate|home)\/?$/.test(location.pathname)) ||
        Date.now()-started>(gemini ? 12*60_000 : creating ? 150000 : 90000)) return restore();
    const now=performance.now();
    for(const id of [...frames.keys()]) {
      const fn=frames.get(id);
      if(!fn) continue;
      cancel(id);
      try{fn(now)}catch(error){console.error(error);}
    }
    for(const [observer,targets] of sizes) {
      const entries=[];
      for(const [target,last] of targets){
        if(!target.isConnected) continue;
        const rect=target.getBoundingClientRect();
        const key=rect.width+"x"+rect.height;
        if(rect.width>0 && rect.height>0 && last!==key) {
          targets.set(target,key);
          entries.push(sizeEntry(target,rect));
        }
      }
      if(entries.length) try{observer.notifyResults(entries,observer)}catch(error){console.error(error)}
    }
    const viewport=new DOMRect(0,0,window.innerWidth,window.innerHeight);
    for(const [observer,targets] of pending) {
      const entries=[];
      const root=observer.root?.getBoundingClientRect?.()||viewport;
      for(const target of targets) {
        if (!target.isConnected || !(mj || (gemini && target.closest('input-area-v2, fieldset, user-query, model-response, message-content, .input-area, .generated-image')) || target.closest('[data-generated-record-key], [role="dialog"]') ||
             target.querySelector?.('[data-generated-record-key], [role="dialog"]'))) continue;
        const rect=target.getBoundingClientRect();
        const x=Math.max(0,root.left,rect.left),y=Math.max(0,root.top,rect.top);
        const width=Math.min(viewport.right,root.right,rect.right)-x;
        const height=Math.min(viewport.bottom,root.bottom,rect.bottom)-y;
        if(!(width>0 && height>0)) continue;
        targets.delete(target);
        entries.push({target,time:performance.now(),boundingClientRect:rect,rootBounds:root,
          intersectionRect:new DOMRect(x,y,width,height),isIntersecting:true,
          intersectionRatio:(width*height)/(rect.width*rect.height)});
      }
      if(entries.length) {
        try { observer.notifyResults(entries,observer); } catch(error){console.error(error);}
      }
    }
  }
  const started=Date.now();
  // Let the composer or result renderer initialise in the tagged task tab.
  // Native tab state, focus and the isolated adapter's view remain unchanged.
  const renderView=!!hidden && !Object.hasOwn(document,"hidden") && !Object.hasOwn(document,"visibilityState");
  if (renderView) {
    Object.defineProperties(document,{
      hidden:{configurable:true,value:false},
      visibilityState:{configurable:true,value:"visible"}
    });
  }
  if(typeof nativeFrame==="function" && typeof nativeCancel==="function") {
    Reflect.set(window,"__pixelFlowFrames",renderKey);
    window.requestAnimationFrame=frame;
    window.cancelAnimationFrame=cancel;
  }
  if(ResultResize)window.ResizeObserver=ResultResize;
  window.IntersectionObserver=ResultObserver;
  const timer=setInterval(measure,160);
  window.addEventListener("pixel-flow-frame",measure);
  if (gemini) window.addEventListener("pixel-flow-refresh-view",refreshView);
  window.addEventListener("pagehide",restore);
  document.addEventListener("visibilitychange",restore);
})();
