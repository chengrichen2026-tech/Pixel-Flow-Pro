import {bytesToBase64,decodeBase64} from "./binary.ts";
// This function is serialized by chrome.scripting. It must not depend on the worker scope.
export async function downloadGeminiOriginal(index: number, expectedUrl: string) {
  if (location.origin !== "https://gemini.google.com" || location.href.split(/[?#]/)[0] !== expectedUrl) {
    throw new Error("Gemini 对话已改变");
  }
  const block = Array.from(document.querySelectorAll("model-response")).at(-1);
  const buttons = Array.from(block?.querySelectorAll<HTMLButtonElement>(
    'button[aria-label*="下载完整尺寸"],button[aria-label*="Download full size" i],button[aria-label*="Download full-size" i]'
  ) ?? []).filter(b=>b.closest("single-image, generated-image, .image-container"));
  const button = buttons[index];
  if (!button || button.disabled || button.getAttribute("aria-disabled")==="true") throw new Error("未找到完整尺寸下载按钮");
  const preview = button.closest("single-image, generated-image, .image-container")?.querySelector("img");
  const minWidth = preview?.naturalWidth ?? 0;
  const minHeight = preview?.naturalHeight ?? 0;
  if (minWidth < 256 || minHeight < 256) throw new Error("Gemini 图片未就绪");
  // Gemini builds the full-size file after clicking Download. Only observe image
  // objects in this dedicated tab, and remove observers when the transfer finishes.
  const create=URL.createObjectURL;
  const originalFetch=window.fetch;
  const presentClick=Object.getOwnPropertyDescriptor(HTMLAnchorElement.prototype,"click");
  const presentDispatch=Object.getOwnPropertyDescriptor(HTMLAnchorElement.prototype,"dispatchEvent");
  const anchorClick=HTMLAnchorElement.prototype.click;
  const anchorDispatch=HTMLAnchorElement.prototype.dispatchEvent;
  let timer=0;
  let listener: ((event:MouseEvent)=>void) | undefined;
  const captured=new Map<string,Blob>();
  const capture=(object: Blob | MediaSource)=>{
    const url=create.call(URL,object);
    if (object instanceof Blob && object.size>100000 && /^(image\/|application\/octet-stream|$)/.test(object.type)) captured.set(url,object);
    return url;
  };
  try {
    const blob=await new Promise<Blob>((resolve,reject)=>{
      timer=window.setTimeout(()=>reject(new Error("等待完整尺寸图片超时")),24000);
      function accept(anchor: HTMLAnchorElement) {
        if (!anchor.href || location.href.split(/[?#]/)[0]!==expectedUrl) return false;
        if (captured.has(anchor.href)) {resolve(captured.get(anchor.href)!);return true;}
        const url=new URL(anchor.href);
        if (anchor.href.startsWith("blob:https://gemini.google.com/") || anchor.href.startsWith("data:image/") ||
            (url.protocol==="https:" && url.hostname.endsWith(".googleusercontent.com") && anchor.hasAttribute("download"))) {
          void fetch(anchor.href).then(r=>r.blob()).then(resolve,reject);
          return true;
        }
        return false;
      }
      HTMLAnchorElement.prototype.click=function(){if(!accept(this)) anchorClick.call(this);};
      HTMLAnchorElement.prototype.dispatchEvent=function(event){
        if (event.type==="click" && accept(this)) return false;
        return anchorDispatch.call(this,event);
      };
      listener=(event:MouseEvent)=>{
        const anchor=event.target instanceof Element ? event.target.closest("a[download]") : null;
        if (anchor instanceof HTMLAnchorElement && accept(anchor)) event.preventDefault();
      };
      document.addEventListener("click",listener,true);
      URL.createObjectURL=(object)=>{
        const url=capture(object);
        const file=captured.get(url);
        if (file && location.href.split(/[?#]/)[0]===expectedUrl) {
          void createImageBitmap(file).then(bitmap=>{
            const sameShape=Math.abs(bitmap.width/bitmap.height-minWidth/minHeight)<0.01;
            const full=sameShape && bitmap.width>=minWidth && bitmap.height>=minHeight;
            bitmap.close();
            if (full) resolve(file);
          }).catch(()=>{});
        }
        return url;
      };
      // Some versions stream the full image directly into a file instead of creating a blob URL.
      window.fetch=async function(...args) {
        const response=await originalFetch.apply(window,args);
        if (response.ok && response.url && /^https:\/\/[a-z0-9.-]+\.googleusercontent\.com\//i.test(response.url) &&
            /^image\//i.test(response.headers.get("content-type")||"")) {
          void response.clone().blob().then(async file=>{
            if (file.size<100000 || file.size>32*1024*1024) return;
            const bitmap=await createImageBitmap(file);
            const same=bitmap.width>=minWidth && bitmap.height>=minHeight && Math.abs(bitmap.width/bitmap.height-minWidth/minHeight)<0.01;
            bitmap.close();
            if (same && location.href.split(/[?#]/)[0]===expectedUrl) resolve(file);
          }).catch(()=>{});
        }
        return response;
      };
      button.click();
    });
    if (!blob.size || blob.size>32*1024*1024) throw new Error("Gemini 原图大小异常");
    const bitmap=await createImageBitmap(blob);
    const width=bitmap.width, height=bitmap.height;
    bitmap.close();
    if (width<minWidth || height<minHeight) throw new Error("完整尺寸文件小于预览");
    const bytes=new Uint8Array(await blob.arrayBuffer());
    const mimeType=bytes[0]===137 && bytes[1]===80 ? "image/png" :
      bytes[0]===255 && bytes[1]===216 ? "image/jpeg" :
      bytes[0]===82 && bytes[8]===87 ? "image/webp" : "";
    if (!mimeType) throw new Error("完整尺寸文件格式无效");
    let binary="";
    for(let i=0;i<bytes.length;i+=32768) binary+=String.fromCharCode(...bytes.subarray(i,i+32768));
    return {base64:btoa(binary),mimeType,width,height};
  } catch(error) { return {error:String(error)}; } finally {
    clearTimeout(timer);
    URL.createObjectURL=create;
    window.fetch=originalFetch;
    if(presentClick) Object.defineProperty(HTMLAnchorElement.prototype,"click",presentClick);
    else delete (HTMLAnchorElement.prototype as Partial<HTMLAnchorElement>).click;
    if(presentDispatch) Object.defineProperty(HTMLAnchorElement.prototype,"dispatchEvent",presentDispatch);
    else delete (HTMLAnchorElement.prototype as Partial<HTMLAnchorElement>).dispatchEvent;
    if(listener)document.removeEventListener("click",listener,true);
  }
}


export function geminiDownloadUrl(item: chrome.downloads.DownloadItem, since: number) {
  if (!(Date.parse(item.startTime)>=since-1000) || item.byExtensionId) return;
  if (item.referrer && !item.referrer.startsWith("https://gemini.google.com/")) return;
  const url=item.finalUrl || item.url;
  if (url.startsWith("blob:https://gemini.google.com/")) return url;
  if (!/^https:\/\/[a-z0-9.-]+\.googleusercontent\.com\//i.test(url)) return;
  if (!/Gemini_Generated_Image/i.test(item.filename) && !/\/(?:gg-dl|rd-gg-dl)\//i.test(url)) return;
  return url;
}

async function signature(blob:Blob) {
  const bitmap=await createImageBitmap(blob);
  try {
    const canvas=new OffscreenCanvas(16,16);
    const context=canvas.getContext("2d")!;
    context.drawImage(bitmap,0,0,16,16);
    return {pixels:context.getImageData(0,0,16,16).data,width:bitmap.width,height:bitmap.height};
  } finally {bitmap.close();}
}

export async function readGeminiOriginal(tabId:number,index:number,expectedUrl:string) {
  const [preview]=await chrome.scripting.executeScript({
    target:{tabId},args:[index],func:async (i:number)=>{
      const block=Array.from(document.querySelectorAll("model-response")).at(-1);
      const img=block?.querySelectorAll<HTMLImageElement>("single-image img, generated-image img, .image-container img")[i];
      if (!img?.naturalWidth) return;
      const canvas=document.createElement("canvas");
      canvas.width=16;canvas.height=16;
      const context=canvas.getContext("2d")!;
      context.drawImage(img,0,0,16,16);
      return {pixels:Array.from(context.getImageData(0,0,16,16).data),width:img.naturalWidth,height:img.naturalHeight};
    }
  });
  if(!preview.result) throw new Error("无法校验 Gemini 图片");
  const sample=preview.result;
  async function checked(blob:Blob) {
    if(!blob.size || blob.size>32*1024*1024 || !/^image\/(png|jpeg|webp)$/.test(blob.type)) throw new Error("原图文件无效");
    const {pixels,width,height}=await signature(blob);
    const difference=pixels.reduce((sum,value,i)=>sum+Math.abs(value-sample.pixels[i]),0)/pixels.length;
    if (difference>18 || width<sample.width || height<sample.height) throw new Error("原图与任务预览不匹配");
    return {base64:bytesToBase64(await blob.arrayBuffer()),mimeType:blob.type,width,height};
  }
  const started=Date.now();
  const pending=new Set<string>();
  const observe=(item:chrome.downloads.DownloadItem)=>{
    const url=geminiDownloadUrl(item,started);
    if (url) pending.add(url);
  };
  chrome.downloads.onCreated.addListener(observe);
  try {
    const [reply]=await chrome.scripting.executeScript({
      target:{tabId},world:"MAIN",func:downloadGeminiOriginal,args:[index,expectedUrl]
    });
    const result=reply?.result;
    if (result?.base64 && result.base64.length<45_000_000) return checked(decodeBase64(result.base64,result.mimeType));
    const records=await chrome.downloads.search({startedAfter:new Date(started-1000).toISOString(),limit:12});
    records.forEach(observe);
    for (const url of pending) {
      try {
        if (url.startsWith("blob:")) {
          const [file]=await chrome.scripting.executeScript({target:{tabId},args:[url],func:async (src:string)=>{
            const blob=await (await fetch(src)).blob();
            return new Promise<string>((resolve,reject)=>{
              const reader=new FileReader();reader.onload=()=>resolve(String(reader.result));reader.onerror=()=>reject(reader.error);
              reader.readAsDataURL(blob);
            });
          }});
          const match=/^data:(image\/(?:png|jpeg|webp));base64,(.+)$/.exec(file.result || "");
          if (match) return await checked(decodeBase64(match[2],match[1]));
        } else {
          const response=await fetch(url,{credentials:"include",signal:AbortSignal.timeout(15000)});
          if(response.ok) return await checked(await response.blob());
        }
      } catch { /* Ignore non-matching or expired files. */ }
    }
    throw new Error((result?.error || "未收到原图")+"，匹配到 "+pending.size+" 个下载");
  } finally {chrome.downloads.onCreated.removeListener(observe);}
}
