import {bytesToBase64,decodeBase64} from "./binary.ts";

// Only an image returned by the native download operation is eligible.
// A larger detail image can still be an aigc_resize_mark preview.
export function jimengSource(src:string, original=false) {
  const url=new URL(src);
  if (url.protocol!=="https:" || url.port || url.username || url.password ||
      !/^p\d+-dreamina-sign\.byteimg\.com$/i.test(url.hostname) || !url.pathname.startsWith("/tos-"))
    throw new Error("即梦图片来源不匹配");
  if (original && /resize|_mark|watermark|thumb/i.test(url.pathname))
    throw new Error("即梦只返回了预览图，未写入画布");
  return url.pathname.split("~")[0].split("/").at(-1)!;
}

// Serialized by scripting.executeScript. Use the site's actual download button,
// capture only the requested image and always restore page functions.
export async function downloadJimengFile(key:string,method="detail") {
  if(location.origin!=="https://jimeng.jianying.com" || !/^[a-zA-Z0-9_-]{12,100}$/.test(key))
    return {error:"即梦任务标识无效"};
  const scope=method==="hover"?'[data-generated-record-body] [class*="image-record-item"]':'[role=dialog]';
  const containers=Array.from(document.querySelectorAll(scope)).filter(d=>
    Array.from(d.querySelectorAll("img")).some(img=>(img.currentSrc||img.src).includes("/"+key+"~") && img.complete && img.naturalWidth>0));
  const container=containers.length===1?containers[0]:undefined;
  const controls=Array.from(container?.querySelectorAll<HTMLElement>('button,[role="button"]')??[]).filter(b=>
    !b.hasAttribute("disabled") && b.getAttribute("aria-disabled")!=="true" &&
    (b.getAttribute("aria-label")==="下载" || (method==="detail" && b.innerText.trim()==="下载")));
  const button=controls.length===1?controls[0]:undefined;
  if (!button) return {error:"未找到同一张图的官方下载按钮"};
  const create=URL.createObjectURL,click=HTMLAnchorElement.prototype.click;
  const descriptor=Object.getOwnPropertyDescriptor(HTMLAnchorElement.prototype,"click");
  let timer=0;
  const captured=new Map<string,Blob>();
  let listener:((event:MouseEvent)=>void)|undefined;
  try {
    const result=await new Promise<Blob|string>((resolve,reject)=>{
      timer=window.setTimeout(()=>reject(Error("即梦官方下载未返回文件")),18000);
      URL.createObjectURL=function(data){
        const url=create.call(URL,data);
        if(data instanceof Blob && data.size>1024 && data.size<=32*1024*1024 &&
            /^(image\/|application\/octet-stream|$)/.test(data.type)) captured.set(url,data);
        return url;
      };
      function accept(anchor:HTMLAnchorElement) {
        if(!anchor.href || !container?.isConnected) return false;
        const blob=captured.get(anchor.href);
        if(blob){resolve(blob);return true;}
        if(/^https:\/\/p\d+-dreamina-sign\.byteimg\.com\/tos-/.test(anchor.href)) {
          resolve(anchor.href);return true;
        }
        if(anchor.href.startsWith("blob:https://jimeng.jianying.com/")) {
          void fetch(anchor.href).then(r=>r.blob()).then(resolve,reject);return true;
        }
        return false;
      }
      HTMLAnchorElement.prototype.click=function(){if(!accept(this))click.call(this)};
      listener=(event:MouseEvent)=>{
        const anchor=event.target instanceof Element?event.target.closest("a"):null;
        if(anchor instanceof HTMLAnchorElement && accept(anchor)) event.preventDefault();
      };
      document.addEventListener("click",listener,true);
      button.click();
    });
    if (typeof result==="string") return {url:result};
    if (!result.size || result.size>32*1024*1024) return {error:"即梦原图大小异常"};
    const reader=new FileReader();
    const base64=await new Promise<string>((resolve,reject)=>{
      reader.onload=()=>resolve(String(reader.result).split(",")[1]);
      reader.onerror=()=>reject(reader.error);
      reader.readAsDataURL(result);
    });
    return {base64};
  } catch(error){return {error:String(error)}} finally {
    clearTimeout(timer);
    URL.createObjectURL=create;
    if(descriptor) Object.defineProperty(HTMLAnchorElement.prototype,"click",descriptor);
    else delete (HTMLAnchorElement.prototype as Partial<HTMLAnchorElement>).click;
    if(listener)document.removeEventListener("click",listener,true);
  }
}

async function getFile(src:string) {
  const response=await fetch(src,{credentials:"omit",redirect:"error",signal:AbortSignal.timeout(18000)});
  if(!response.ok) throw Error("即梦下载失败 HTTP "+response.status);
  return response.blob();
}
async function sample(blob:Blob) {
  if(!blob.size || blob.size>32*1024*1024) throw Error("即梦图片大小异常");
  const bitmap=await createImageBitmap(blob);
  try {
    const ctx=new OffscreenCanvas(16,16).getContext("2d")!;
    ctx.drawImage(bitmap,0,0,16,16);
    return {width:bitmap.width,height:bitmap.height,pixels:ctx.getImageData(0,0,16,16).data};
  } finally {bitmap.close()}
}
export function verifyJimengSize(w:number,h:number,pw:number,ph:number) {
  if (w<pw || h<ph || Math.max(w,h)<1024 || Math.abs(w*ph/(h*pw)-1)>0.025)
    throw Error("即梦下载图尺寸与原图不符，未使用缩略图");
}
export async function readJimengOriginal(tabId:number,preview:string,method="detail") {
  const key=jimengSource(preview);
  const since=Date.now();
  const [response]=await chrome.scripting.executeScript({
    target:{tabId},world:"MAIN",func:downloadJimengFile,args:[key,method]
  });
  const result=response?.result;
  const urls:string[]=[];
  if (result?.url) urls.push(result.url);
  if (!result?.base64 && !urls.length) {
    const items=await chrome.downloads.search({startedAfter:new Date(since-500).toISOString(),limit:12});
    for (const item of items) {
      const url=item.finalUrl||item.url;
      if(!item.byExtensionId && (!item.referrer || item.referrer.startsWith("https://jimeng.jianying.com/")) &&
         url.includes("/"+key+"~") && /^https:\/\/p\d+-dreamina-sign\.byteimg\.com\/tos-/.test(url)) urls.push(url);
    }
  }
  let file:Blob;
  if (result?.base64 && result.base64.length<45000000) file=decodeBase64(result.base64,"application/octet-stream");
  else if (urls.length) {
    if(jimengSource(urls[0],true)!==key) throw Error("即梦文件与当前图片不匹配");
    file=await getFile(urls[0]);
  } else throw Error(result?.error||"即梦未返回官方下载文件");
  const [image,thumb]=await Promise.all([sample(file),getFile(preview).then(sample)]);
  verifyJimengSize(image.width,image.height,thumb.width,thumb.height);
  const delta=image.pixels.reduce((acc,value,i)=>acc+Math.abs(value-thumb.pixels[i]),0)/image.pixels.length;
  if(delta>20) throw Error("即梦原图与当前预览不匹配，未写入画布");
  const data=await file.arrayBuffer();
  const b=new Uint8Array(data);
  const mimeType=b[0]===137&&b[1]===80?"image/png":b[0]===255&&b[1]===216?"image/jpeg":
    b[0]===82&&b[8]===87?"image/webp":"";
  if(!mimeType) throw Error("即梦原图格式无效");
  return {mimeType,base64:bytesToBase64(data),width:image.width,height:image.height};
}
