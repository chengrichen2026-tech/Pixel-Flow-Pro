import { bytesToBase64 } from "./binary.ts";
import type { WebProvider } from "../types";
import type { TaskRunRecord } from "../storage/task-run-repository";
import { concreteBrowserConversationUrl } from "./chatgpt-url.ts";

const mjJobPattern=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
type StudioState = Record<string,unknown>;

// Only one composer may be filling in a shared account at a time. A pinned
// generation occupies a browser slot but no longer needs the composer.
export function studioHasOwnRecord(m?:StudioState) {
  if (!m || m.phase!=="submitted" || !m.recordId) return false;
  if (m.browserProvider==="midjourney") return pinnedMjJob(m);
  return m.browserProvider==="jimeng" && typeof m.recoveryWorkspace==="string" &&
    !!concreteBrowserConversationUrl(m.recoveryWorkspace,"jimeng");
}

export function studioClaimConflict(peers:Iterable<StudioState>, current:StudioState, event:StudioState, url?:string) {
  if (!event.recordId || event.type==="TASK_ERROR") return false;
  const mj=current.browserProvider==="midjourney";
  if (mj && Array.isArray(current.excludedJobs) && current.excludedJobs.includes(event.recordId)) return true;
  const workspace=url || current.recoveryWorkspace;
  if (!mj && current.recoveryWorkspace && url && current.recoveryWorkspace!==url) return true;
  for (const other of peers) {
    if (current===other || current.browserProvider!==other.browserProvider) continue;
    if (mj ? other.recordId===event.recordId : workspace && workspace===other.recoveryWorkspace) return true;
  }
  return false;
}

export function canRestartMjComposer(m:StudioState, tab:Pick<chrome.tabs.Tab,"id"|"url"|"active"|"status">, now:number, createdHere=false) {
  return m.browserProvider==="midjourney" && m.mjAttempt===0 && m.mjStage==="waiting" &&
    (m.phase==="preparing_tab" || m.phase==="sending") && !m.submittedAt && !m.recordId &&
    typeof m.startedAt==="number" && now-m.startedAt>=15000 && now-m.startedAt<90000 &&
    tab.id===m.tabId && tab.active===false && tab.status==="complete" &&
    (tab.url==="https://www.midjourney.com/imagine#pixel-flow-create" ||
      (createdHere && tab.url==="https://www.midjourney.com/imagine"));
}

export function pinnedMjJob(m:StudioState) {
  return m.browserProvider==="midjourney" && m.mjStage==="observing" && m.phase==="submitted" &&
    typeof m.recordId==="string" && mjJobPattern.test(m.recordId) && m.expectedCount===4 &&
    Array.isArray(m.baseline) && !m.baseline.includes(m.recordId);
}

// Called inside the scheduler lock. An old document, duplicate listener or
// restarted worker cannot acquire a second permit for the same run.
export function acceptsMjEvent(current:StudioState, event:StudioState) {
  if(current.mjAttempt===undefined) return true;
  if(current.studioRun!==event.studioRun || current.mjAttempt!==event.mjAttempt) return false;
  if(event.type==="TASK_RESULT") return pinnedMjJob(current) && event.recordId===current.recordId &&
    event.conversationUrl==="https://www.midjourney.com/jobs/"+current.recordId &&
    Array.isArray(event.images) && event.images.length===4;
  if(event.type==="TASK_ERROR") return !current.recordId || event.mjReadbackTimeout===true;
  if(event.type!=="TASK_STATUS") return false;
  if(event.mjStage==="waiting" || event.mjStage==="editing") {
    if(event.status==="uploading") return current.mjStage==="editing" && event.mjStage==="editing";
    return current.mjStage==="waiting" && event.status==="sending" && !event.recordId;
  }
  if(event.mjStage==="dispatch") return current.mjStage==="editing" && !current.submittedAt &&
    event.status==="sending" && event.expectedCount===4 && !event.recordId && Array.isArray(event.baseline);
  return current.mjStage==="dispatch" && event.status==="generating" &&
    pinnedMjJob({...event,phase:"submitted",baseline:current.baseline}) &&
    event.conversationUrl==="https://www.midjourney.com/jobs/"+event.recordId;
}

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

// A hidden feed can stall both before the job appears and while rendering the final grid.
export function shouldRefreshMidjourney(message: Record<string,unknown>, tab: Pick<chrome.tabs.Tab,"active"|"url"|"status">, now:number) {
  return message.browserProvider==="midjourney" && message.phase==="submitted" &&
    Array.isArray(message.baseline) && typeof message.submittedAt==="number" &&
    now-message.submittedAt>=(message.recordId?45000:20000) &&
    (!message.feedRefreshed || (typeof message.lastFeedRefresh==="number" && now-message.lastFeedRefresh>=55000)) &&
    Number(message.feedRefreshCount||0)<4 &&
    tab.status==="complete" && !tab.active && tab.url?.split(/[?#]/)[0]==="https://www.midjourney.com/imagine";
}

export function jimengRecoveryWorkspace(message: Record<string,unknown>,tab:Pick<chrome.tabs.Tab,"active"|"url"|"status">,now:number) {
  if(message.browserProvider!=="jimeng" || message.phase!=="submitted" || tab.active ||
      tab.status!=="complete" || !Array.isArray(message.baseline) ||
      (!message.recordId && (message.baseline.length!==0 || message.initialWorkspace)) ||
      !message.prompt || typeof message.submittedAt!=="number" ||
      now-message.submittedAt<30000 || Number(message.feedRefreshCount||0)>=3 ||
      now-Number(message.lastFeedRefresh||-Infinity)<55000 || message.collectingOriginals) return;
  const url=concreteBrowserConversationUrl(tab.url,"jimeng");
  if (!url || (message.recoveryWorkspace && url!==message.recoveryWorkspace)) return;
  return url;
}

export async function connectStudio(tabId: number, message: Record<string, unknown>, resume = false) {
  const probe = () => chrome.tabs.sendMessage(tabId, { type:"CHECK_STUDIO", taskId:message.taskId }).catch(() => null);
  let state = await probe();
  if (!state) {
    await chrome.scripting.executeScript({target:{tabId}, files:["studioContentScript.js"]});
    state = await probe();
  }
  if (!state || state.provider !== message.browserProvider) throw new Error("无法连接目标生图页面");
  if (message.browserProvider==="jimeng" && !resume && state.protocol!==3) throw new Error("即梦页面版本不支持 0 积分校验，未提交，请重新加载 Pixel Flow");
  if (message.mjAttempt!==undefined && state.protocol!==2) throw new Error("Midjourney 页面版本不匹配，未发送");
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
      // An original that was missing seconds ago can now be available.
      const res=await fetch(prefix+extension,{redirect:"error",cache:"no-store",signal:AbortSignal.timeout(12000)});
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

// Check one slot before requesting the other three. A pending job may return
// 403/404 until all originals have been published. Never submit a prompt here.
export type MjSlotCache = Map<number,NonNullable<Awaited<ReturnType<typeof readMjOriginal>>>>;
export async function probeMidjourneyOriginals(job:string,tabId:number,slots:MjSlotCache=new Map()) {
  if (!mjJobPattern.test(job)) return;
  async function slot(index:number) {
    const saved=slots.get(index);
    if(saved) return saved;
    const [page]=await chrome.scripting.executeScript({
      target:{tabId},func:readMjOriginal,args:[job,index]
    }).catch(()=>[]);
    if (!page?.result?.base64) return;
    slots.set(index,page.result);
    return page.result;
  }
  const first=await slot(0);
  if (!first) return;
  const rest=await Promise.all([1,2,3].map(slot));
  if (rest.every(Boolean)) return [first,...rest];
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
