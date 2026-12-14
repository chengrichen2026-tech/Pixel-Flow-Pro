import { bytesToBase64 } from "./binary.ts";
import type { WebProvider } from "../types";
import type { TaskRunRecord } from "../storage/task-run-repository";
import { concreteBrowserConversationUrl } from "./chatgpt-url.ts";

// A retry that never acquired a job ID must not hide the last failed download.
// Never cross a successful run or provider change to find an older job.
export function recoverableMidjourneyUrl(runs: TaskRunRecord[]) {
  for (let i=runs.length-1;i>=0;i--) {
    const run=runs[i];
    if (run.provider!=="midjourney" || !["failed","canceled"].includes(run.status)) return;
    if (run.conversationUrl) {
      if (run.status==="failed") return concreteBrowserConversationUrl(run.conversationUrl,"midjourney");
      return;
    }
  }
}

// A background Create feed may stop rendering new rows. Refresh it at most once
// after submission, retaining the original baseline for observe-only recovery.
export function shouldRefreshMidjourney(message: Record<string,unknown>, tab: Pick<chrome.tabs.Tab,"active"|"url"|"status">, now:number) {
  return message.browserProvider==="midjourney" && message.phase==="submitted" &&
    !message.recordId && !message.feedRefreshed && Array.isArray(message.baseline) &&
    typeof message.submittedAt==="number" && now-message.submittedAt>=20000 &&
    tab.status==="complete" && !tab.active && tab.url?.split(/[?#]/)[0]==="https://www.midjourney.com/imagine";
}

export async function connectStudio(tabId: number, message: Record<string, unknown>, resume = false) {
  const probe = () => chrome.tabs.sendMessage(tabId, { type:"CHECK_STUDIO", taskId:message.taskId }).catch(() => null);
  let state = await probe();
  if (!state) {
    await chrome.scripting.executeScript({target:{tabId}, files:["studioContentScript.js"]});
    state = await probe();
  }
  if (!state || state.provider !== message.browserProvider) throw new Error("无法连接目标生图页面");
  if (state.active && resume) return;
  const result = await chrome.tabs.sendMessage(tabId, {...message, type: resume ? "RESUME_STUDIO" : "EXECUTE_STUDIO"});
  if (!result?.accepted) throw new Error("生图页面正在处理其他任务");
}

export function studioAssetSources(provider: WebProvider, src: string, recordId: string): string[] {
  const url = new URL(src);
  if (url.protocol !== "https:" || url.username || url.password || url.port) throw new Error("图片地址无效");
  if (provider === "jimeng" && /^p\d+-dreamina-sign\.byteimg\.com$/.test(url.hostname) && url.pathname.startsWith("/tos-")) return [url.href];
  const match = /^\/([a-f0-9-]{36})\/0_([0-3])(?:_[\w-]+)?\.(?:webp|png|jpe?g)$/i.exec(url.pathname);
  if (provider === "midjourney" && url.hostname === "cdn.midjourney.com" && match && match[1] === recordId) {
    const original=url.origin + "/" + match[1] + "/0_" + match[2];
    // Create shows WebP thumbnails for both PNG and JPEG originals.
    return [original+".png",original+".jpeg"];
  }
  throw new Error("图片地址与生成平台或任务不匹配");
}

// Executed in an isolated extension world on the task's Midjourney page.
// Keep the site's own request context and restrict downloads to this job's four originals.
export async function readMjOriginal(job:string,index:number) {
  if (location.origin!=="https://www.midjourney.com" || !/^[a-f0-9-]{36}$/i.test(job) ||
      !Number.isInteger(index) || index<0 || index>3 ||
      !(location.pathname==="/imagine" || location.pathname==="/jobs/"+job)) return;
  const prefix="https://cdn.midjourney.com/"+job+"/0_"+index;
  for (const extension of [".jpeg",".png"]) {
    try {
      const res=await fetch(prefix+extension,{redirect:"error",signal:AbortSignal.timeout(12000)});
      if (!res.ok) continue;
      const blob=await res.blob();
      if (!/^image\/(jpeg|png|webp)$/.test(blob.type)||!blob.size||blob.size>32*1024*1024) continue;
      const bitmap=await createImageBitmap(blob);
      const valid=Math.min(bitmap.width,bitmap.height)>=256;
      bitmap.close();
      if (!valid) continue;
      const reader=new FileReader();
      const base64=await new Promise<string>((resolve,reject)=>{
        reader.onload=()=>resolve(String(reader.result).split(",")[1]);
        reader.onerror=()=>reject(reader.error);
        reader.readAsDataURL(blob);
      });
      return {base64,mimeType:blob.type};
    } catch { /* Worker handles network errors and unfinished jobs. */ }
  }
}

export async function studioImage(provider: WebProvider, src: string, recordId: string) {
  let failure: unknown;
  const sources=studioAssetSources(provider, src, recordId);
  // Try both original formats before waiting for publication. Never return a grid thumbnail.
  const delays=provider==="midjourney" ? [0,1200,2500,5000,9000,14000] : [0,1200];
  for (const delay of delays) {
    if (delay) await new Promise(resolve=>setTimeout(resolve,delay));
    for (const source of sources) {
      try {
        const response=await fetch(source, {redirect:"error",cache:"no-store",credentials:provider==="midjourney"?"include":"omit",signal:AbortSignal.timeout(12000)});
        if (!response.ok) {
          failure=new Error("下载图片失败 HTTP " + response.status);
          if (response.status===403 || response.status===404) continue;
          break;
        }
        const blob = await response.blob();
        if (!/^image\/(webp|png|jpeg)$/.test(blob.type) || !blob.size || blob.size > 32*1024*1024) throw new Error("图片格式或大小异常");
        const bitmap = await createImageBitmap(blob);
        const ok = Math.min(bitmap.width, bitmap.height) >= 256;
        bitmap.close();
        if (!ok) throw new Error("图片尺寸过小");
        return {base64: bytesToBase64(await blob.arrayBuffer()), mimeType:blob.type};
      } catch (error) { failure=error; break; }
    }
  }
  throw failure;
}

// The task ID is authoritative. Preview suffixes and lazy-loaded thumbnails can change.
export function midjourneyImages(recordId:string,tabId?:number) {
  if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(recordId)) throw new Error("Midjourney 记录无效");
  return Promise.all([0,1,2,3].map(async index=>{
    if (tabId!==undefined) {
      const [page]=await chrome.scripting.executeScript({
        target:{tabId},func:readMjOriginal,args:[recordId,index]
      }).catch(()=>[]);
      if (page?.result?.base64) return page.result;
    }
    return studioImage("midjourney","https://cdn.midjourney.com/"+recordId+"/0_"+index+".png",recordId);
  }));
}
