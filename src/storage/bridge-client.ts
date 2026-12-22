// Bridge is optional. When it is unavailable, the extension uses the original
// IndexedDB backend and can open normally.
const extensionId = typeof chrome !== "undefined" && chrome.runtime?.id;
const bridgeStatusUrl = "http://127.0.0.1:43128/storage/status";

export async function probeBridge(fetcher: typeof fetch = fetch, installed = Boolean(extensionId)): Promise<boolean> {
  if (!installed) return false;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 700);
  try {
    const response = await fetcher(bridgeStatusUrl, {
      method: "POST",
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
      headers: { "X-Pixel-Flow": "storage-v1", "Content-Type": "application/json" },
      body: "{}",
      signal: controller.signal
    });
    if (!response.ok) return false;
    const state = await response.json() as { ready?: boolean };
    return state.ready === true;
  } catch {
    return false;
  } finally {
    clearTimeout(timeout);
  }
}

// This runs before the database module is created, so the page and service
// worker select the same backend from the first operation.
export const localMode = await probeBridge();
export const storageBackend = localMode ? "sqlite" : "indexeddb";
export type Group = "uploads" | "products" | "references" | "results";
export type AssetInfo = {id:string; createdAt:number; sha256:string; size:number; type:string; group:Group};
export type BinaryAsset = {id:string; createdAt?:number; blob:Blob; group?:Group};

async function send(action:string,body:BodyInit,headers:Record<string,string>={}) {
  const reply=await fetch("http://127.0.0.1:43128/storage/"+action,{
    method:"POST",cache:"no-store",credentials:"omit",redirect:"error",
    headers:{"X-Pixel-Flow":"storage-v1",...headers},body,
    signal:AbortSignal.timeout(90000)
  });
  if(!reply.ok)throw new Error((await reply.json()).error||"本地存储访问失败");
  return reply;
}

export async function storage<T>(action:string,input:unknown={}):Promise<T>{
  return (await send(action,JSON.stringify(input),{"Content-Type":"application/json"})).json();
}
export async function sha256(bytes:ArrayBuffer) {
  const hash=await crypto.subtle.digest("SHA-256",bytes);
  return [...new Uint8Array(hash)].map(n=>n.toString(16).padStart(2,"0")).join("");
}
export async function sendAsset(asset:BinaryAsset,group:Group,mode:"upload"|"stage"|"check"="upload"):Promise<AssetInfo>{
  const {blob,id}=asset;
  const hash=await sha256(await blob.arrayBuffer());
  if(mode!=="check"){
    const result=await (await send(mode,blob,{"X-Group":group,"X-Type":blob.type||"application/octet-stream","X-Sha256":hash})).json();
    if(result.sha256!==hash||result.size!==blob.size)throw Error("图片校验失败");
  }
  return {id,createdAt:asset.createdAt??0,group,type:blob.type||"application/octet-stream",size:blob.size,sha256:hash};
}
export async function fetchImage(id:string) {
  const reply=await send("image",JSON.stringify({id}),{"Content-Type":"application/json"});
  if(reply.headers.get("Content-Type")!=="application/octet-stream")return undefined;
  const info:AssetInfo=JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(reply.headers.get("X-Asset-Info")!),c=>c.charCodeAt(0))));
  const blob=await reply.blob();
  if (info.id!==id || blob.size!==info.size)throw Error("图片数据不完整");
  return {...info,blob:blob.slice(0,blob.size,info.type)};
}
