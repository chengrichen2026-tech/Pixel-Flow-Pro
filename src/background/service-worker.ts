// Transitional source recovery: the service worker is now generated from this
// TypeScript entry. Remaining in-file module markers will be extracted one at a
// time under the generation architecture baseline.
// @ts-nocheck

import {
  BROWSER_LAUNCH_GAP_MS,
  MAX_BROWSER_CONCURRENCY,
  MAX_CONCURRENCY,
  cancelTask,
  complete,
  createQueueSnapshot,
  emptyQueue,
  enqueue,
  fail,
  reconcileQueue,
  restoreQueueSnapshot
} from "../domain/queue";
import { appendAspectRatioPrompt } from "../domain/aspect-ratio";
import { createTaskScopeKey, parseTaskScopeKey } from "./task-scope";
import { createTaskNotificationId, notificationIdToCanvasUrl } from "./notification-target";
import { isTerminalRunStatus } from "../domain/task-run";
import { isDuplicateTerminalRunEvent, projectRunToLegacyTask, resolveTaskRuntime, runEventPatch, runEventStatus } from "../domain/run-projection";
import { TaskRunRepository } from "../storage/task-run-repository";
import { openDatabase } from "../storage/disk-database";
import { NodeCanvasDatabase } from "../storage/database";
import { ProjectRepository } from "../storage/project-repository";
import { KeyedSerialQueue } from "./keyed-serial-queue";
import { base64ToBytes, bytesToBase64, decodeBase64, sha256Hex } from "./binary";
import { CHATGPT_ADAPTER_VERSION, isExtensionMessage } from "./protocol";
import { concreteBrowserConversationUrl, concreteChatGptConversationUrl, expectedBrowserConversationMatches, expectedChatGptConversationMatches, resolveBrowserTaskConversationUrl, resolveTaskConversationUrl } from "./chatgpt-url";
import { ChatGptAdapterReconnectError, probeAdapter, sendWithCurrentChatGptAdapter } from "./chatgpt-adapter-bridge";
import { connectStudio, midjourneyImages, probeMidjourneyOriginals, recoverableMidjourneyUrl, shouldRefreshMidjourney, jimengRecoveryWorkspace } from "./studio-bridge";
import { canRestartMjComposer, acceptsMjEvent, pinnedMjJob, studioHasOwnRecord, studioClaimConflict } from "./studio-bridge";
import { readJimengOriginal } from "./jimeng-original";
import { isStudio } from "./chatgpt-url";
import { asWebProvider, webProviders } from "../domain/generation-ui";
import { GEMINI_ADAPTER_VERSION, refreshGeminiView, waitForGeminiPage, geminiNeedsRefresh, probeGeminiAdapter, sendWithCurrentGeminiAdapter } from "./gemini-adapter-bridge";
import { TaskTabGrouper } from "./task-tab-grouper";
import { ConversationUnavailableError, TabRegistry, createWebTaskTab } from "./tab-registry";
import { prepareSilentTab, validSilentWait } from "./silent-web";
import { apiWorkerRequest, waitForApiWorkerJob } from "./api-worker-client";
import { TeamGatewayUnavailable, cancelTeamGatewayJob, teamGatewayRequest, teamGatewayResultRequest, teamGatewaySettings } from "./team-gateway-http";
import { TEAM_TASKBOX_BASE_URL, TEAM_TASKBOX_WORKER_API_KEY } from "../team-taskbox-config";
import { UpscaleController } from "./upscale-controller";
import { validateUpscaleTile } from "../domain/image-upscale";
import { applyTaskMessage, getTaskInputs } from "./generation-projector";
import { planProjectDeletion } from "../domain/project-deletion";

var database = openDatabase(() => new NodeCanvasDatabase());
var projectRepository = new ProjectRepository(database);
var taskRunRepository = new TaskRunRepository(database.runs);
const upscaleController = new UpscaleController(projectRepository, taskRunRepository, undefined, async(projectId)=>broadcast({type:"TASK_STATUS",projectId,persisted:true}));

// src/background/serviceWorker.ts
var tabRegistry = new TabRegistry(chrome.tabs, new TaskTabGrouper(chrome.tabs, chrome.tabGroups));
var projectWrites = new KeyedSerialQueue();
var schedulerWrites = new KeyedSerialQueue();
var activeTabWrites = new KeyedSerialQueue();
var queue = emptyQueue();
var pendingScopes = /* @__PURE__ */ new Map();
var browserTaskMessages = /* @__PURE__ */ new Map();
var resumedBrowserUrls = /* @__PURE__ */ new Map();
var browserRecoveryReloadedAt = /* @__PURE__ */ new Map();
var lastBrowserLaunchAt = 0;
var startupRecoveryReady = Promise.resolve();
const localWebProvider = (mode) => isStudio(mode) ? mode : mode === "gemini" ? "gemini" : "chatgpt";
const isLocalWebMode = (mode) => mode === "browser" || mode === "gemini" || isStudio(mode);
const normalizedGenerationMode = (mode) => isStudio(mode) ? mode : mode === "api" ? "api" : mode === "team" ? "team" : mode === "team_web" ? "team_web" : mode === "gemini" ? "gemini" : "browser";
var schedulerReady = chrome.storage.session.get(["schedulerState", "activeTaskTabs", "browserTaskMessages"]).then(async ({ schedulerState, activeTaskTabs, browserTaskMessages: storedBrowserTaskMessages }) => {
  const restored = restoreQueueSnapshot(schedulerState);
  queue = restored.queue;
  for (const [key, projectId] of restored.pendingScopes) {
    const scope = parseTaskScopeKey(key) ?? { projectId, taskId: key };
    pendingScopes.set(key, scope);
  }
  if (Array.isArray(activeTaskTabs)) {
    for (const entry of activeTaskTabs) {
      if (Array.isArray(entry) && typeof entry[0] === "string" && typeof entry[1] === "number") {
        tabRegistry.map(entry[0], entry[1]);
      }
    }
  }
  if (Array.isArray(storedBrowserTaskMessages)) {
    for (const entry of storedBrowserTaskMessages) if (Array.isArray(entry) && typeof entry[0] === "string") browserTaskMessages.set(entry[0], recoveryMessage(entry[1]));
    await saveBrowserTaskMessages();
  }
  await reconcileTaskRunProjections();
  for (const project of await projectRepository.listProjects()) {
    const latestRuns = await taskRunRepository.latestByProject(project.id);
    for (const task of project.graph.nodes) {
      if (task.kind !== "task" || !isLocalWebMode(task.generationMode)) continue;
      const runtime = resolveTaskRuntime(task, latestRuns.get(task.id));
      if (!runtime.active || !["sending", "submitted", "generating", "delivering"].includes(runtime.status)) continue;
      const provider = localWebProvider(task.generationMode);
      if (isStudio(provider)) {
        const key = createTaskScopeKey(project.id, task.id);
        const saved = browserTaskMessages.get(key);
        if (saved?.studioRun === latestRuns.get(task.id)?.id && saved?.tabId) {
          tabRegistry.map(key, saved.tabId, saved.expectedConversationUrl, provider);
          if (!queue.running.includes(key)) queue.running.push(key);
          pendingScopes.set(key, {projectId:project.id,taskId:task.id});
        } else browserTaskMessages.delete(key);
        continue;
      }
      const conversationUrl = concreteBrowserConversationUrl(runtime.conversationUrl, provider);
      if (!conversationUrl) continue;
      const key = createTaskScopeKey(project.id, task.id);
      const storedMessage = browserTaskMessages.get(key);
      browserTaskMessages.set(key, recoveryMessage({
          ...storedMessage,
          type: provider === "gemini" ? "EXECUTE_IN_GEMINI" : "EXECUTE_IN_CHATGPT_V3",
          browserProvider: provider,
          projectId: project.id,
          taskId: task.id,
          prompt: appendAspectRatioPrompt(task.prompt, task.aspectRatio ?? "auto"),
          images: [],
          expectsImages: true,
          expectedConversationUrl: conversationUrl,
          startedAt: latestRuns.get(task.id)?.startedAt ?? Date.now(),
          submittedAt: latestRuns.get(task.id)?.updatedAt ?? Date.now(),
          phase: "submitted"
        }));
      if (!queue.running.includes(key)) queue.running.push(key);
      pendingScopes.set(key, { projectId: project.id, taskId: task.id });
      tabRegistry.map(key, provider==="gemini" ? storedMessage?.tabId : void 0, conversationUrl, provider);
    }
  }
  await saveBrowserTaskMessages();
  await saveScheduler();
});
void schedulerReady.then(() => {
  if (browserTaskMessages.size > 0) scheduleBrowserResultRecoveryAlarm();
});
async function saveBrowserTaskMessages() {
  await chrome.storage.session.set({ browserTaskMessages: [...browserTaskMessages] });
}
function recoveryMessage(message) {
  return { ...message, images: [] };
}
async function saveScheduler() {
  await chrome.storage.session.set({
    schedulerState: createQueueSnapshot(
      queue,
      new Map([...pendingScopes].map(([key, scope]) => [key, scope.projectId]))
    )
  });
}
chrome.action.onClicked.addListener(() => {
  void chrome.tabs.create({ url: chrome.runtime.getURL("index.html") });
});
async function waitForTabReady(tabId, timeoutMs = 30_000) {
  const current = await chrome.tabs.get(tabId);
  if (current.status === "complete") return;
  await new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(updated);
      chrome.tabs.onRemoved.removeListener(removed);
    };
    const updated = (changedId, info) => {
      if (changedId !== tabId || info.status !== "complete") return;
      cleanup();
      resolve();
    };
    const removed = (removedId) => {
      if (removedId !== tabId) return;
      cleanup();
      reject(new Error("ChatGPT任务标签页在准备完成前被关闭"));
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("等待ChatGPT任务标签页就绪超过30秒"));
    }, timeoutMs);
    chrome.tabs.onUpdated.addListener(updated);
    chrome.tabs.onRemoved.addListener(removed);
  });
}
async function reloadTabAndWait(tabId, timeoutMs = 30_000) {
  await new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(updated);
      chrome.tabs.onRemoved.removeListener(removed);
    };
    const finish = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      error ? reject(error) : resolve();
    };
    const updated = (changedId, info) => {
      if (changedId === tabId && info.status === "complete") finish();
    };
    const removed = (removedId) => {
      if (removedId === tabId) finish(new Error("ChatGPT任务标签页在恢复连接时被关闭"));
    };
    const timer = setTimeout(() => finish(new Error("刷新ChatGPT任务标签页后等待页面就绪超过30秒")), timeoutMs);
    chrome.tabs.onUpdated.addListener(updated);
    chrome.tabs.onRemoved.addListener(removed);
    void chrome.tabs.reload(tabId).catch(finish);
  });
}
async function broadcast(message) {
  try {
    await chrome.runtime.sendMessage(message);
  } catch {
  }
}
async function persistAndBroadcast(message) {
  const loaded = await projectRepository.loadProject(message.projectId);
  const tileTask = loaded?.graph.nodes.find(node=>node.id===message.taskId&&node.kind==='task');
  if (tileTask?.upscaleParentId && message.type==='TASK_RESULT') {
    const parent = loaded.graph.nodes.find(node=>node.id===tileTask.upscaleParentId&&node.kind==='task');
    if (!parent || parent.runtimeStatus==='canceled' || parent.upscale?.token!==tileTask.upscaleToken) return;
    try {
      if(message.images?.length!==1)throw new Error('分块必须返回一张图片');
      const bitmap=await createImageBitmap(decodeBase64(message.images[0].base64,message.images[0].mimeType||'image/png'));
      try{validateUpscaleTile(bitmap.width,bitmap.height,parent.upscale.plan.side*parent.upscale.plan.scale);}finally{bitmap.close();}
    }catch(error){message={type:'TASK_ERROR',projectId:message.projectId,taskId:message.taskId,reason:'invalid_upscale_tile',detail:String(error)};}
  }
  let applied = false;
  await projectWrites.run(message.projectId, async () => {
    await projectRepository.mutateGenerationState(message.projectId, async (project, projectRepository, taskRunRepository) => {
      const task = project.graph.nodes.find((node) => node.id === message.taskId && node.kind === "task");
      if (!task) return project;
      let run = await taskRunRepository.latest(message.projectId, message.taskId);
      if (message.expectedRunId && (run?.id !== message.expectedRunId || isTerminalRunStatus(run.status))) return project;
      if (!run) run = await taskRunRepository.start(message.projectId, message.taskId, normalizedGenerationMode(task.generationMode));
      const status = runEventStatus(message);
      if (!status || isDuplicateTerminalRunEvent(run.status, status)) return project;
      run = await taskRunRepository.advance(run.id, status, runEventPatch(message));
      applied = true;
      return applyTaskMessage(project, message, (blob) => projectRepository.saveAsset(blob), run);
    });
  });
  if (applied) {
    if(tileTask?.upscaleParentId) {
      await projectWrites.run(message.projectId,()=>upscaleController.finish(message.projectId,tileTask.upscaleParentId));
      await broadcast({type:'TASK_STATUS',projectId:message.projectId,taskId:tileTask.upscaleParentId,persisted:true});
    }
    // The canvas reads saved assets from IndexedDB. Never broadcast four full-size files.
    await broadcast({ type:message.type,projectId:message.projectId,taskId:message.taskId,persisted:true });
  }
}
async function reconcileTaskRunProjections() {
  for (const project of await projectRepository.listProjects()) {
    const latestRuns = await taskRunRepository.latestByProject(project.id);
    if (latestRuns.size === 0) continue;
    const needsProjection = project.graph.nodes.some((node) => {
      if (node.kind !== "task") return false;
      const run = latestRuns.get(node.id);
      if (!run) return false;
      const projection = projectRunToLegacyTask(run);
      return node.status !== projection.status
        || node.runtimeStatus !== projection.runtimeStatus
        || node.recoverableResult !== projection.recoverableResult
        || node.statusDetail !== projection.statusDetail
        || node.apiJobId !== projection.apiJobId
        || node.conversationUrl !== (projection.conversationUrl ?? node.conversationUrl);
    });
    if (!needsProjection) continue;
    await projectWrites.run(project.id, () => projectRepository.mutateProject(project.id, (current) => ({
      ...current,
      graph: {
        ...current.graph,
        nodes: current.graph.nodes.map((node) => {
          if (node.kind !== "task") return node;
          const run = latestRuns.get(node.id);
          if (!run) return node;
          const projection = projectRunToLegacyTask(run);
          return { ...node, ...projection, conversationUrl: projection.conversationUrl ?? node.conversationUrl };
        })
      }
    })));
  }
}
async function startTaskRun(projectId, taskId) {
  const project = await projectRepository.loadProject(projectId);
  const task = project?.graph.nodes.find((node) => node.id === taskId && node.kind === "task");
  if (!task) throw new Error("找不到本地任务");
  return taskRunRepository.start(projectId, taskId, normalizedGenerationMode(task.generationMode));
}
async function removeActiveScope(key) {
  await activeTabWrites.run("active-tabs", async () => {
    const state = await chrome.storage.session.get(["activeTaskScopes", "activeTaskTabs"]);
    const active = new Map(
      Array.isArray(state.activeTaskScopes) ? state.activeTaskScopes : []
    );
    active.delete(key);
    const tabs = new Map(
      Array.isArray(state.activeTaskTabs) ? state.activeTaskTabs : []
    );
    tabs.delete(key);
    await chrome.storage.session.set({ activeTaskScopes: [...active], activeTaskTabs: [...tabs] });
  });
}
async function rememberActiveTab(key, tabId) {
  await activeTabWrites.run("active-tabs", async () => {
    const state = await chrome.storage.session.get("activeTaskTabs");
    const tabs = new Map(
      Array.isArray(state.activeTaskTabs) ? state.activeTaskTabs : []
    );
    tabs.set(key, tabId);
    await chrome.storage.session.set({ activeTaskTabs: [...tabs] });
  });
}
var API_RECOVERY_ALARM = "pixel-flow-api-recovery";
var BROWSER_RESULT_RECOVERY_ALARM = "pixel-flow-browser-result-recovery";
var TEAM_WEB_WORKER_ALARM = "pixel-flow-team-web-worker";
var PROJECT_PROVIDER_CANCEL_ALARM = "pixel-flow-project-provider-cancel";
var PROJECT_PROVIDER_CANCEL_STORAGE = "pixelFlowPendingProjectProviderCancels";
var TEAM_WEB_PROJECT_ID = "pixel-flow-team-web-worker";
var TEAM_WEB_ACTIVE_STORAGE = "pixelFlowTeamWebWorkerActiveJob";
var TEAM_WEB_ACTIVE_JOBS_STORAGE = "pixelFlowTeamWebWorkerActiveJobs";
const TEAM_WEB_MAX_CONCURRENCY = 5;
const activeTeamWebJobs = new Map();
const teamWebDeliveries = new Map();
let projectProviderCancelDrain;

async function enqueueProjectProviderCancellations(cancellations) {
  if (!cancellations.length) return;
  const state = await chrome.storage.local.get(PROJECT_PROVIDER_CANCEL_STORAGE);
  const existing = Array.isArray(state[PROJECT_PROVIDER_CANCEL_STORAGE]) ? state[PROJECT_PROVIDER_CANCEL_STORAGE] : [];
  const byJob = new Map([...existing, ...cancellations].map(item => [item.jobId, item]));
  await chrome.storage.local.set({ [PROJECT_PROVIDER_CANCEL_STORAGE]: [...byJob.values()] });
  chrome.alarms.create(PROJECT_PROVIDER_CANCEL_ALARM, { delayInMinutes: 0.05 });
  void drainProjectProviderCancellations();
}

async function drainProjectProviderCancellations() {
  if (projectProviderCancelDrain) return projectProviderCancelDrain;
  projectProviderCancelDrain = (async () => {
    const state = await chrome.storage.local.get(PROJECT_PROVIDER_CANCEL_STORAGE);
    const pending = Array.isArray(state[PROJECT_PROVIDER_CANCEL_STORAGE]) ? state[PROJECT_PROVIDER_CANCEL_STORAGE] : [];
    if (!pending.length) {
      await chrome.alarms.clear(PROJECT_PROVIDER_CANCEL_ALARM);
      return;
    }
    const failed = [];
    await Promise.all(pending.map(async item => {
      try {
        if (["team", "team_web"].includes(item.provider)) await cancelTeamGatewayJob(item.jobId);
        else await apiWorkerRequest(`/jobs/${item.jobId}`, { method: "DELETE" });
        teamResultDownloads.delete(item.jobId);
      } catch {
        failed.push(item);
      }
    }));
    if (failed.length) {
      await chrome.storage.local.set({ [PROJECT_PROVIDER_CANCEL_STORAGE]: failed });
      chrome.alarms.create(PROJECT_PROVIDER_CANCEL_ALARM, { delayInMinutes: 1 });
    } else {
      await chrome.storage.local.remove(PROJECT_PROVIDER_CANCEL_STORAGE);
      await chrome.alarms.clear(PROJECT_PROVIDER_CANCEL_ALARM);
    }
  })().finally(() => { projectProviderCancelDrain = undefined; });
  return projectProviderCancelDrain;
}
const teamResultDownloads = new Map();
let teamWebTickPromise;
function singleFlight(map, key, run) {
  if (map.has(key)) return map.get(key);
  const pending = Promise.resolve().then(run);
  map.set(key, pending);
  pending.catch(() => { if (map.get(key) === pending) map.delete(key); });
  return pending;
}
var teamWebWorkerReady = Promise.all([
  schedulerReady,
  chrome.storage.local.get([TEAM_WEB_ACTIVE_STORAGE, TEAM_WEB_ACTIVE_JOBS_STORAGE])
]).then(([, stored]) => {
  const restored = Array.isArray(stored[TEAM_WEB_ACTIVE_JOBS_STORAGE]) ? stored[TEAM_WEB_ACTIVE_JOBS_STORAGE] : stored[TEAM_WEB_ACTIVE_STORAGE] ? [stored[TEAM_WEB_ACTIVE_STORAGE]] : [];
  for (const active of restored.filter(item => item?.job?.id)) {
    activeTeamWebJobs.set(active.job.id, active);
    const provider = asWebProvider(active.job.webProvider);
    if (isStudio(provider)) {
      const key = activeTeamWebKey(active);
      const saved = browserTaskMessages.get(key);
      if (saved?.tabId) tabRegistry.map(key, saved.tabId, saved.expectedConversationUrl, provider);
      continue;
    }
    const conversationUrl = concreteBrowserConversationUrl(active.conversationUrl, provider);
    if (!conversationUrl) continue;
    const key = createTaskScopeKey(TEAM_WEB_PROJECT_ID, active.job.id);
    const message = recoveryMessage({
    type: "EXECUTE_IN_CHATGPT_V3",
    browserProvider: provider,
    projectId: TEAM_WEB_PROJECT_ID,
    taskId: active.job.id,
    prompt: active.job.prompt,
    images: [],
    expectsImages: true,
    expectedConversationUrl: conversationUrl,
    startedAt: active.startedAt,
    submittedAt: active.submittedAt ?? active.startedAt,
    phase: "submitted"
  });
    browserTaskMessages.set(key, message);
    tabRegistry.map(key, void 0, conversationUrl, provider);
  }
  if (activeTeamWebJobs.size) scheduleBrowserResultRecoveryAlarm();
});
void teamWebWorkerReady.then(() => teamWebWorkerTick()).catch(() => void 0);
function scheduleApiRecoveryAlarm() {
  chrome.alarms.create(API_RECOVERY_ALARM, { delayInMinutes: 0.5, periodInMinutes: 0.5 });
}
function scheduleBrowserResultRecoveryAlarm() {
  // Do not move an existing check into the future on every new task.
  void chrome.alarms.get(BROWSER_RESULT_RECOVERY_ALARM).then(existing=>{
    if(!existing && browserTaskMessages.size) chrome.alarms.create(BROWSER_RESULT_RECOVERY_ALARM, { delayInMinutes: 0.5, periodInMinutes: 0.5 });
  });
}
function scheduleTeamWebWorkerAlarm() {
  chrome.alarms.create(TEAM_WEB_WORKER_ALARM, { delayInMinutes: 0.5, periodInMinutes: 0.5 });
}
const collectingWebImages=new Set();
const mjReadbacks=new Set();
const jimengReadbacks=new Map();
// Counts are diagnostic only. Do not save browser URLs, page contents or tab ids.
let webTaskActivations=0;
chrome.tabs.onActivated.addListener(({tabId})=>{
  if(tabRegistry.taskForTab(tabId)||jimengReadbacks.has(tabId)||mjReadbacks.has(tabId)) webTaskActivations++;
});
async function refreshOwnedWebTask(key,message,tab) {
  if (browserTaskMessages.get(key)!==message || !tabRegistry.ownsTab(key,tab.id) || collectingWebImages.has(key)) return false;
  message.lastFeedRefresh=Date.now();
  message.feedRefreshCount=(message.feedRefreshCount||0)+1;
  message.feedRefreshed=true;
  await saveBrowserTaskMessages();
  if (browserTaskMessages.get(key)!==message || collectingWebImages.has(key) || !tabRegistry.ownsTab(key,tab.id)) return false;
  if (message.browserProvider==="jimeng" && message.recoveryWorkspace) {
    const live=await chrome.tabs.get(tab.id);
    if(live.active || !expectedBrowserConversationMatches(live.url,message.recoveryWorkspace,"jimeng")) return false;
    const next=new URL(live.url);
    next.hash="pixel-flow-result-"+next.searchParams.get("workspace");
    if (next.href!==live.url) await chrome.tabs.update(tab.id,{url:next.href});
    if (browserTaskMessages.get(key)!==message || collectingWebImages.has(key) || !tabRegistry.ownsTab(key,tab.id)) return false;
  }
  await reloadTabAndWait(tab.id);
  if (browserTaskMessages.get(key)===message && tabRegistry.ownsTab(key,tab.id)) await prepareSilentTab(tab.id,message.browserProvider);
  return browserTaskMessages.get(key)===message && tabRegistry.ownsTab(key,tab.id);
}
const mjProbes=new Map();
async function readMjJobPage(recordId,probeOnly=false,slots=undefined,retryPartial=undefined) {
  if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(recordId)) throw Error("无效的作品编号");
  const url="https://www.midjourney.com/jobs/"+recordId;
  const tab=await chrome.tabs.create({url, active:false});
  mjReadbacks.add(tab.id);
  try {
    await waitForTabReady(tab.id);
    const live=await chrome.tabs.get(tab.id);
    if (!expectedBrowserConversationMatches(live.url,url,"midjourney")) return;
    if (!probeOnly) return await midjourneyImages(recordId,tab.id);
    const images=await probeMidjourneyOriginals(recordId,tab.id,slots);
    if (!images && retryPartial && slots?.size) return await retryPartial(tab.id);
    return images;
  } finally {
    mjReadbacks.delete(tab.id);
    const live=await chrome.tabs.get(tab.id).catch(()=>null);
    if (live && !live.active && expectedBrowserConversationMatches(live.url,url,"midjourney"))
      await chrome.tabs.remove(tab.id).catch(()=>{});
  }
}
function checkMjOriginals(key,message,tab) {
  if (message.browserProvider!=="midjourney" || !message.recordId || message.phase!=="submitted" ||
      !tabRegistry.ownsTab(key,tab.id) || message.tabId!==tab.id || message.baseline?.includes(message.recordId) ||
      browserTaskMessages.get(key)!==message || collectingWebImages.has(key) || mjProbes.has(key) ||
      Date.now()-message.submittedAt<20000 || Date.now()-(message.lastOriginalCheck||0)<19000) return;
  message.lastOriginalCheck=Date.now();
  message.originalChecks=(message.originalChecks||0)+1;
  const jobOnly=message.originalChecks>=2 && message.originalChecks<=4;
  const probe=(jobOnly?readMjJobPage(message.recordId,true):probeMidjourneyOriginals(message.recordId,tab.id)).then(async images=>{
    if (images?.length!==4 || browserTaskMessages.get(key)!==message || !tabRegistry.ownsTab(key,tab.id) ||
        collectingWebImages.has(key) || message.expectedCount!==4) return false;
    collectingWebImages.add(key);
    try {
      const url="https://www.midjourney.com/jobs/"+message.recordId;
      return await handlePageTaskMessage({...message,type:"TASK_RESULT",conversationUrl:url,images,responseText:""},tab);
    } finally {collectingWebImages.delete(key);}
  }).catch(()=>false).finally(()=>mjProbes.delete(key));
  mjProbes.set(key,probe);
}
// Original bytes stay in memory only. The saved job ID is sufficient to
// resume after worker suspension, even when the Create document is gone.
const mjDownloads=new WeakMap();
const MJ_FAST_RETRY_MS=3000;
const MJ_FAST_RETRY_LIMIT=5;
function pollMjJob(key,m,trigger="alarm") {
  const owns=()=>browserTaskMessages.get(key)===m && queue.running.includes(key) &&
    tabRegistry.ownsTab(key,m.tabId) && pinnedMjJob(m);
  if (!owns()) return;
  const state=mjDownloads.get(m) ?? {slots:new Map()};
  mjDownloads.set(m,state);
  // The page sends its final-grid signal only once. It can arrive during a probe.
  if (trigger==="ready") state.pageReady=true;
  if (state.pending) return;
  const fast=trigger==="retry";
  const alarm=trigger==="alarm";
  const now=Date.now();
  if (alarm && (now-m.submittedAt<20000 || now-(m.lastOriginalCheck||0)<12000)) return;
  if (state.timer!==undefined) {
    clearTimeout(state.timer);
    state.timer=undefined;
  }
  const url="https://www.midjourney.com/jobs/"+m.recordId;
  const finish=body=>handlePageTaskMessage({...m,...body,conversationUrl:url},{id:m.tabId});
  if (fast) m.mjFastChecks=(m.mjFastChecks||0)+1;
  if (alarm) m.lastOriginalCheck=now;
  m.originalChecks=(m.originalChecks||0)+1;
  // Fast checks must not shift the alarm or change its feed/job-page rotation.
  const regularChecks=m.originalChecks-(m.mjFastChecks||0);
  const retryBudget=()=>(state.pageReady || state.slots.size>0) &&
    state.slots.size<4 && (m.mjFastChecks||0)<MJ_FAST_RETRY_LIMIT &&
    Date.now()-m.submittedAt<20*60000;
  const canRetry=()=>state.creatorAvailable!==false && retryBudget();
  // When the original Create tab is gone, keep this single read-only job
  // page alive for the same bounded retries. It never becomes the owner.
  const retryOnJobPage=async tabId=>{
    m.loaded=state.slots.size;
    while (owns() && retryBudget()) {
      await new Promise(resolve=>setTimeout(resolve,MJ_FAST_RETRY_MS));
      if (!owns() || !retryBudget()) return;
      const tab=await chrome.tabs.get(tabId).catch(()=>null);
      if (!owns() || !tab || !expectedBrowserConversationMatches(tab.url,url,"midjourney")) return;
      m.mjFastChecks=(m.mjFastChecks||0)+1;
      m.originalChecks++;
      const images=await probeMidjourneyOriginals(m.recordId,tabId,state.slots);
      m.loaded=state.slots.size;
      if (images) return images;
    }
  };
  const attempt=async()=>{
    if (now-m.submittedAt>=20*60000) {
      return finish({type:"TASK_ERROR",reason:"studio_interrupted",recovery:true,mjReadbackTimeout:true,
        detail:"Midjourney 原图未收齐，可按原作品恢复图片，未重复生成"});
    }
    // The job page and the Create feed can have different CDN access.
    // After two misses refresh only the owned feed, never the submission.
    let images;
    const checkFeed=!alarm || regularChecks%2===1;
    if (checkFeed) {
      const tab=await chrome.tabs.get(m.tabId).catch(()=>null);
      state.creatorAvailable=!!tab;
      if (tab && owns() && alarm && regularChecks>1 && shouldRefreshMidjourney(m,tab,now)) {
        try {
          if (await refreshOwnedWebTask(key,m,tab) && owns()) await connectStudio(m.tabId,m,true);
        } catch { m.readbackErrors=(m.readbackErrors||0)+1; }
      }
      if (owns() && tab) images=await probeMidjourneyOriginals(m.recordId,m.tabId,state.slots);
    }
    // A partial batch can usually be finished on the same tab. Reserve new
    // job tabs for regular recovery or a creator that has already closed.
    if (!images && owns() && !fast && (!checkFeed || !state.slots.size || !canRetry()))
      images=await readMjJobPage(m.recordId,true,state.slots,state.creatorAvailable===false?retryOnJobPage:undefined);
    m.loaded=state.slots.size;
    if (!owns() || images?.length!==4 || images.some(i=>!i?.base64 || !/^image\/(png|jpeg|webp)$/.test(i.mimeType))) return;
    collectingWebImages.add(key);
    try { return await finish({type:"TASK_RESULT",images,responseText:""}); }
    finally { collectingWebImages.delete(key); }
  };
  state.pending=attempt().catch(()=>{m.readbackErrors=(m.readbackErrors||0)+1;})
    .finally(()=>{
      state.pending=undefined;
      if (!owns() || !canRetry()) return;
      state.timer=setTimeout(()=>{
        state.timer=undefined;
        pollMjJob(key,m,"retry");
      },MJ_FAST_RETRY_MS);
    });
}

// Replace an unclaimed local composer once. The new epoch is durable before
// reload. A late editor claim from the old document fails under the same lock.
async function restartMjComposer(key,m) {
  if (m?.mjStage!=="waiting" || m.mjAttempt!==0) return;
  const owns=()=>queue.running.includes(key) && tabRegistry.ownsTab(key,m.tabId);
  const eligible=tab=>canRestartMjComposer(m,tab,Date.now(),tabRegistry.canReloadTab(key,m.tabId));
  let replacement;
  try {
    const tab=await chrome.tabs.get(m.tabId);
    if(!eligible(tab)) return;
    await schedulerWrites.run("scheduler",async()=>{
      if(!owns() || browserTaskMessages.get(key)!==m ||
         !eligible(await chrome.tabs.get(m.tabId))) return;
      replacement={...m,mjAttempt:1,phase:"preparing_tab"};
      browserTaskMessages.set(key,replacement);
      await saveBrowserTaskMessages();
    });
    if(!replacement || !owns() || browserTaskMessages.get(key)!==replacement) return;
    const current=await chrome.tabs.get(m.tabId);
    if(!eligible(current)) throw Error("创作页状态已变化，未发送");
    if(current.url==="https://www.midjourney.com/imagine")
      await chrome.tabs.update(m.tabId,{url:current.url+"#pixel-flow-create"});
    await reloadTabAndWait(m.tabId);
    if (!owns() || browserTaskMessages.get(key)!==replacement) return;
    const live=await chrome.tabs.get(m.tabId);
    if (live.active || !/^https:\/\/www\.midjourney\.com\/imagine(?:#pixel-flow-create)?$/.test(live.url))
      throw Error("创作页已切换，未发送");
    await prepareSilentTab(m.tabId,"midjourney");
    const project=await projectRepository.loadProject(m.projectId);
    const task=project?.graph.nodes.find(n=>n.id===m.taskId && n.generationMode==="midjourney");
    if (!task || task.prompt!==m.prompt || (task.aspectRatio??"auto")!==m.ratio ||
        JSON.stringify(getTaskInputs(project.graph,m.taskId).map(i=>i.node.assetId))!==JSON.stringify(m.mjInputIds))
      throw Error("任务输入已变更，未发送");
    const {images}=await prepareTaskRequest(project,m.taskId,task);
    if (owns() && browserTaskMessages.get(key)===replacement)
      await connectStudio(m.tabId,{...replacement,images});
  } catch(error) {
    if (replacement && browserTaskMessages.get(key)===replacement && owns())
      await handlePageTaskMessage({...replacement,type:"TASK_ERROR",reason:"studio_interrupted",recovery:true,detail:String(error)},{id:m.tabId});
  }
}
async function reconcileBrowserTaskResults() {
  await schedulerReady;
  if (browserTaskMessages.size === 0) {
    await chrome.alarms.clear(BROWSER_RESULT_RECOVERY_ALARM);
    return;
  }
  for (const [key, message] of browserTaskMessages) {
    if (!queue.running.includes(key) && ![...activeTeamWebJobs.values()].some(active => createTaskScopeKey(TEAM_WEB_PROJECT_ID, active.job.id) === key)) continue;
    if (collectingWebImages.has(key) || teamWebDeliveries.has(message.taskId)) continue;
    if (isStudio(message.browserProvider)) {
      try {
        if (message.mjAttempt!==undefined && pinnedMjJob(message)) {
          pollMjJob(key,message);
          continue;
        }
        if (message.mjStage==="waiting" && message.mjAttempt===0) {
          await restartMjComposer(key,message);
          if (browserTaskMessages.get(key)!==message) continue;
        }
        const tab = await chrome.tabs.get(message.tabId);
        if (tab.status==="loading" && Date.now()-message.startedAt<150000) continue;
        if (!expectedBrowserConversationMatches(tab.url, undefined, message.browserProvider)) throw new Error("生图标签已离开目标站点");
        if (message.phase !== "submitted" && Date.now() - message.startedAt > 150000) {
          if (message.mjAttempt!==undefined) throw Error("Midjourney "+(message.phase==="uploading"?"参考图上传":message.mjStage==="waiting"?"等待编辑器":"准备输入")+"超时，未确认发送");
          throw new Error("网页准备超时，请检查登录或上传状态，未自动重发");
        }
        if (Date.now() - message.startedAt > 20*60_000) throw new Error("网页生图等待超时，请先检查平台记录，未自动重发");
        if (message.phase === "submitted" && tab.status === "complete") {
          if (browserTaskMessages.get(key)!==message) continue;
          if (message.browserProvider==="midjourney" && message.recordId && !tab.active && !shouldRefreshMidjourney(message,tab,Date.now())) {
            checkMjOriginals(key,message,tab);
          }
          if (mjProbes.has(key)) continue;
          const workspace=jimengRecoveryWorkspace(message,tab,Date.now());
          if (workspace || shouldRefreshMidjourney(message,tab,Date.now())) {
            if (workspace) message.recoveryWorkspace=workspace;
            if(!await refreshOwnedWebTask(key,message,tab)) continue;
            if(workspace && !expectedBrowserConversationMatches((await chrome.tabs.get(tab.id)).url,workspace,"jimeng"))
              throw Error("即梦工作区已变化，未读取其他记录");
          }
          await connectStudio(message.tabId, message, true);
        }
      } catch (error) {
        await handlePageTaskMessage({...message, type:"TASK_ERROR", reason:"studio_interrupted", recovery:true, detail:String(error)}, {id:message.tabId});
      }
      continue;
    }
    try {
      const provider = message.browserProvider === "gemini" ? "gemini" : "chatgpt";
      if (provider==="gemini" && message.tabId && tabRegistry.ownsTab(key,message.tabId)) {
        const tab=await chrome.tabs.get(message.tabId);
        const age=Date.now()-message.startedAt;
        if (browserTaskMessages.get(key)!==message || collectingWebImages.has(key)) continue;
        if (age>20*60_000 || (message.phase!=="submitted" && age>(message.phase==="manual_action" ? 15*60_000 : 240_000))) {
          await handlePageTaskMessage({...message,type:"TASK_ERROR",reason:"timeout",recovery:true,
            detail:"Gemini 网页未返回确认或结果，请检查网页记录，后台不会重新提交"},tab);
          continue;
        }
        if (message.phase!=="submitted" || tab.status!=="complete") continue;
        const url=concreteBrowserConversationUrl(tab.url,provider);
        if (!url || !expectedBrowserConversationMatches(url,message.expectedConversationUrl,provider)) continue;
        const state=await probeGeminiAdapter(chrome.tabs,tab.id,message);
        if (geminiNeedsRefresh(message,tab,state,Date.now())) {
          message.expectedConversationUrl=url;
          if (!await refreshOwnedWebTask(key,message,tab)) continue;
          const live=await chrome.tabs.get(tab.id);
          if (!expectedBrowserConversationMatches(live.url,url,provider)) continue;
        } else if (state?.submitActive) continue;
        await chrome.tabs.sendMessage(tab.id,{...message,type:"RESUME_GEMINI_RESULT",images:[]});
        continue;
      }
      const mapped = await tabRegistry.ensure(key, message.expectedConversationUrl, provider);
      let adapterState = provider === "gemini" ? await probeGeminiAdapter(chrome.tabs, mapped.tabId, message) : await probeAdapter(chrome.tabs, mapped.tabId, message);
      if (!adapterState) {
        await chrome.scripting.executeScript({ target: { tabId: mapped.tabId }, files: [provider === "gemini" ? "geminiContentScript.js" : "contentScript.js"] });
        adapterState = provider === "gemini" ? await probeGeminiAdapter(chrome.tabs, mapped.tabId, message) : await probeAdapter(chrome.tabs, mapped.tabId, message);
      }
      if (message.phase !== "submitted" || adapterState?.submitActive || teamWebDeliveries.has(message.taskId)) continue;
      const concreteUrl = concreteBrowserConversationUrl(mapped.conversationUrl, provider);
      if (!concreteUrl) continue;
      await chrome.tabs.sendMessage(mapped.tabId, { ...message, type: provider === "gemini" ? "RESUME_GEMINI_RESULT" : "RESUME_CHATGPT_RESULT", images: [] });
      const lastReloadedAt = browserRecoveryReloadedAt.get(key) ?? 0;
      if (Date.now() - (message.submittedAt ?? message.startedAt ?? 0) > 12e4 && Date.now() - lastReloadedAt > 9e4) {
        browserRecoveryReloadedAt.set(key, Date.now());
        await chrome.tabs.reload(mapped.tabId);
      }
    } catch {
    }
  }
}
const TEAM_GATEWAY_CHUNK_CHARACTERS = 6e5;
const TEAM_GATEWAY_CHUNK_PACE_MS = 250;
async function submitTeamGatewayJob(input, existingJobId, onJobCreated) {
  const health = await teamGatewayRequest("/health");
  if (input.webProvider && input.webProvider !== "chatgpt" && !(Number(health.protocolVersion) >= 11)) {
    throw new Error("任务箱未升级到协议 v11，已停止提交以免错发到 GPT");
  }
  await input.assertActive?.();
  if (Number(health.protocolVersion || 1) < 2) {
    if (existingJobId) throw new Error("团队任务箱暂不支持续传，已保留原任务");
    const submitted = await teamGatewayRequest("/jobs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input)
    });
    await onJobCreated?.(submitted.id);
    return submitted;
  }
  if (Number(health.protocolVersion || 1) < 4) {
    throw new Error("团队任务箱版本过旧，暂不支持 Flare / Sunburst 模型选择");
  }
  if (input.provider === "chatgpt_web" && Number(health.protocolVersion || 1) < 5) {
    throw new Error("团队任务箱版本过旧，暂不支持 Team Web");
  }
  const images = Array.isArray(input.images) ? input.images : [];
  const submitted = existingJobId ? { id: existingJobId } : await teamGatewayRequest("/jobs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        requestId: input.requestId,
        webProvider: input.webProvider,
        prompt: input.prompt,
        ratio: input.ratio,
        imageCount: images.length,
        resultDelivery: input.provider === "chatgpt_web" && Number(health.protocolVersion) >= 10 ? "storage" : input.provider === "chatgpt_web" && Number(health.protocolVersion) >= 6 ? "bundle" : "direct",
        imageModel: input.imageModel === "sunburst" ? "sunburst" : "flare",
        provider: input.provider === "chatgpt_web" ? "chatgpt_web" : "codex_cloud"
      })
  });
  if (!submitted?.id) throw new Error("团队任务箱未返回任务编号");
  await onJobCreated?.(submitted.id);
  // A retried creation can return the original job after it has already queued.
  if (submitted.status && submitted.status !== "uploading") return submitted;
  const jobId = submitted.id;
  async function writeInput(endpoint, options) {
    for (let attempt = 0; ; attempt += 1) {
      await input.assertActive?.();
      try {
        const response = await teamGatewayRequest(`/jobs/${jobId}/${endpoint}`, options);
        if (endpoint === "input-chunks") return;
        if (response?.id === jobId && response.status !== "uploading") return response;
        // Even a successful HTTP response may be missing its submit receipt.
        throw new TeamGatewayUnavailable("未收到团队任务提交回执");
      } catch (error) {
        if (!(error instanceof TeamGatewayUnavailable)) throw error;
        await input.onReconnect?.();
        const delay = Math.max(error.retryAfterMs, Math.min(30_000, 1000 * 2 ** attempt));
        await new Promise(resolve => setTimeout(resolve, delay));
        const remote = await readTeamGatewayJob(jobId, input.assertActive);
        await input.assertActive?.();
        if (remote.status !== "uploading") return remote;
        if (attempt >= 6) throw new Error(`团队任务上传中断，已保留原任务：${error.message}`);
      }
    }
  }
  for (let imageIndex = 0; imageIndex < images.length; imageIndex += 1) {
    const image = images[imageIndex];
    const totalChunks = Math.max(1, Math.ceil(image.base64.length / TEAM_GATEWAY_CHUNK_CHARACTERS));
    for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex += 1) {
      const remote = await writeInput("input-chunks", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          imageIndex,
          chunkIndex,
          totalChunks,
          name: image.name,
          mimeType: image.mimeType,
          base64: image.base64.slice(chunkIndex * TEAM_GATEWAY_CHUNK_CHARACTERS, (chunkIndex + 1) * TEAM_GATEWAY_CHUNK_CHARACTERS)
        })
      });
      if (remote) return remote;
      if (chunkIndex + 1 < totalChunks) await new Promise(resolve => setTimeout(resolve, TEAM_GATEWAY_CHUNK_PACE_MS));
    }
  }
  return writeInput("submit", { method: "POST" });
}
async function downloadTeamGatewayImages(job) {
  return singleFlight(teamResultDownloads, job.id, () => downloadTeamGatewayImagesOnce(job));
}
async function downloadTeamGatewayImagesOnce(job) {
  const images = Array.isArray(job.images) ? job.images : [];
  if (images.every((image) => typeof image.base64 === "string")) return images;
  return (await Promise.all(images.map(async (image, fallbackIndex) => {
    if (typeof image.downloadUrl === "string") {
      if (!image.downloadUrl.startsWith("https://")) throw new Error("团队生图直传地址无效");
      let response;
      if (typeof image.proxyPath === "string" && image.proxyPath.startsWith("/jobs/")) {
        try {
          response = await teamGatewayResultRequest(image.proxyPath);
        } catch (error) {
          if (Number(error?.status || 0) > 0 && Number(error.status) < 500) throw error;
          response = await fetch(image.downloadUrl, { cache: "no-store" });
        }
      } else {
        response = await fetch(image.downloadUrl, { cache: "no-store" });
      }
      if (!response.ok) throw new Error(`团队生图直传下载返回 HTTP ${response.status}`);
      const buffer = await response.arrayBuffer();
      if (Number.isInteger(image.byteLength) && buffer.byteLength !== image.byteLength) {
        throw new Error("团队生图直传文件大小校验失败");
      }
      if (typeof image.sha256 === "string" && await sha256Hex(buffer) !== image.sha256) {
        throw new Error("团队生图直传文件完整性校验失败");
      }
      if (image.mimeType === "application/vnd.pixel-flow.images+json") {
        const bundle = JSON.parse(new TextDecoder().decode(buffer));
        if (!Array.isArray(bundle.images) || bundle.images.length < 1 || bundle.images.length > 10) throw new Error("团队结果包格式无效");
        if (bundle.version === 1 && bundle.images.every(item => /^image\/(png|jpeg|webp)$/.test(item.mimeType) && typeof item.base64 === "string" && /^[A-Za-z0-9+/]+={0,2}$/.test(item.base64))) return bundle.images;
        if (bundle.version === 2 && bundle.images.every(item => /^image\/(png|jpeg|webp)$/.test(item.mimeType) && typeof item.downloadUrl === "string" && item.downloadUrl.startsWith("https://") && Number.isInteger(item.byteLength) && typeof item.sha256 === "string")) {
          return Promise.all(bundle.images.map(async item => {
            const response = await fetch(item.downloadUrl, { cache: "no-store" });
            if (!response.ok) throw new Error(`团队生图图片下载返回 HTTP ${response.status}`);
            const imageBuffer = await response.arrayBuffer();
            if (imageBuffer.byteLength !== item.byteLength || await sha256Hex(imageBuffer) !== item.sha256) throw new Error("团队生图图片完整性校验失败");
            return { base64: bytesToBase64(imageBuffer), mimeType: item.mimeType };
          }));
        }
        throw new Error("团队结果包格式无效");
      }
      return [{ base64: bytesToBase64(buffer), mimeType: image.mimeType || response.headers.get("Content-Type") || "image/png" }];
    }
    const imageIndex = Number.isInteger(image.imageIndex) ? image.imageIndex : fallbackIndex;
    const chunks = [];
    for (let chunkIndex = 0; chunkIndex < image.totalChunks; chunkIndex += 1) {
      const chunk = await teamGatewayRequest(`/jobs/${job.id}/result-chunks/${imageIndex}/${chunkIndex}`);
      chunks.push(chunk.base64);
      if (chunkIndex + 1 < image.totalChunks) await new Promise((resolveWait) => setTimeout(resolveWait, TEAM_GATEWAY_CHUNK_PACE_MS));
    }
    return {
      base64: chunks.join(""),
      mimeType: image.mimeType || "image/png"
    };
  }))).flat();
}
async function createTeamPreview(image) {
  if (typeof createImageBitmap !== "function" || typeof OffscreenCanvas !== "function") return null;
  const source = new Blob([base64ToBytes(image.base64)], { type: image.mimeType || "image/png" });
  const bitmap = await createImageBitmap(source);
  try {
    const scale = Math.min(1, 480 / Math.max(bitmap.width, bitmap.height));
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext("2d");
    if (!context) return null;
    context.drawImage(bitmap, 0, 0, width, height);
    const preview = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.78 });
    return {
      base64: bytesToBase64(await preview.arrayBuffer()),
      mimeType: "image/jpeg"
    };
  } finally {
    bitmap.close();
  }
}
async function teamWebWorkerSettings() {
  const values = await chrome.storage.local.get([
    "pixelFlowTeamWebWorkerRelayUrl",
    "pixelFlowTeamWebWorkerDeviceToken",
    "pixelFlowTeamWebWorkerId",
    "pixelFlowTeamWebWorkerEnabled", "pixelFlowWorkerPlatforms"
  ]);
  const relayUrl = TEAM_TASKBOX_BASE_URL;
  const deviceToken = typeof values.pixelFlowTeamWebWorkerDeviceToken === "string" ? values.pixelFlowTeamWebWorkerDeviceToken.trim() : "";
  const workerId = typeof values.pixelFlowTeamWebWorkerId === "string" ? values.pixelFlowTeamWebWorkerId.trim() : "";
  const platforms = Array.isArray(values.pixelFlowWorkerPlatforms)
    ? webProviders.filter(p => values.pixelFlowWorkerPlatforms.includes(p)) : ["chatgpt"];
  return { relayUrl, deviceToken, workerId, platforms, enabled: values.pixelFlowTeamWebWorkerEnabled === true };
}
function teamWebWorkerErrorMessage(payload, status) {
  const message = typeof payload?.message === "string" ? payload.message.trim() : "";
  if (message) return message;
  const error = payload?.error;
  if (typeof error === "string" && error.trim()) return error.trim();
  if (error && typeof error.message === "string" && error.message.trim()) return error.message.trim();
  if (error && typeof error.code === "string" && error.code.trim()) return error.code.trim();
  return `网页生图任务箱返回 HTTP ${status}`;
}
async function teamWebWorkerRequest(path, options = {}) {
  const settings = await teamWebWorkerSettings();
  if (!settings.enabled || !settings.relayUrl || !settings.deviceToken || !settings.workerId) throw new Error("网页生图机尚未配对或已暂停");
  let lastError;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      const response = await fetch(`${settings.relayUrl}/web-worker${path}`, {
        ...options,
        headers: {
          Authorization: `Bearer ${TEAM_TASKBOX_WORKER_API_KEY}`,
          "X-Pixel-Web-Worker-Token": settings.deviceToken,
          ...(options.body ? { "Content-Type": "application/json" } : {}),
          ...(options.headers || {})
        }
      });
      const payload = await response.json().catch(() => ({}));
      if (response.ok) return payload;
      const error = new Error(teamWebWorkerErrorMessage(payload, response.status));
      error.status = response.status;
      if (response.status !== 429 && response.status < 500) throw error;
      lastError = error;
      if (attempt === 4) throw error;
      const retryAfter = Number(response.headers.get("Retry-After"));
      await new Promise((resolveWait) => setTimeout(resolveWait, Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1e3 : Math.min(16e3, 1e3 * 2 ** attempt)));
    } catch (error) {
      if (Number.isFinite(Number(error?.status))) throw error;
      lastError = error;
      if (attempt === 4) throw error;
      await new Promise((resolveWait) => setTimeout(resolveWait, Math.min(16e3, 1e3 * 2 ** attempt)));
    }
  }
  throw lastError ?? new Error("网页生图任务箱持续不可用");
}
async function saveActiveTeamWebJobs() {
  const jobs = [...activeTeamWebJobs.values()];
  if (jobs.length) await chrome.storage.local.set({ [TEAM_WEB_ACTIVE_JOBS_STORAGE]: jobs });
  else await chrome.storage.local.remove(TEAM_WEB_ACTIVE_JOBS_STORAGE);
  await chrome.storage.local.remove(TEAM_WEB_ACTIVE_STORAGE);
}
function activeTeamWebKey(active) {
  return active?.job?.id ? createTaskScopeKey(TEAM_WEB_PROJECT_ID, active.job.id) : "";
}
async function downloadTeamWebInputs(job) {
  return Promise.all((job.inputImages || []).map(async (descriptor) => {
    const chunks = [];
    for (let chunkIndex = 0; chunkIndex < descriptor.totalChunks; chunkIndex += 1) {
      const chunk = await teamWebWorkerRequest(`/jobs/${job.id}/input-chunks/${descriptor.imageIndex}/${chunkIndex}`);
      chunks.push(chunk.base64);
    }
    return {
      name: descriptor.name,
      mimeType: descriptor.mimeType || "image/png",
      base64: chunks.join("")
    };
  }));
}
async function uploadTeamWebImage(jobId, image, endpoint, imageIndex, name) {
  const totalChunks = Math.max(1, Math.ceil(image.base64.length / TEAM_GATEWAY_CHUNK_CHARACTERS));
  for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex += 1) {
    await teamWebWorkerRequest(`/jobs/${jobId}/${endpoint}`, {
      method: "POST",
      body: JSON.stringify({
        imageIndex,
        chunkIndex,
        totalChunks,
        name,
        mimeType: image.mimeType || "image/png",
        base64: image.base64.slice(chunkIndex * TEAM_GATEWAY_CHUNK_CHARACTERS, (chunkIndex + 1) * TEAM_GATEWAY_CHUNK_CHARACTERS)
      })
    });
    if (chunkIndex + 1 < totalChunks) await new Promise((resolveWait) => setTimeout(resolveWait, TEAM_GATEWAY_CHUNK_PACE_MS));
  }
}
async function uploadTeamWebStorageResult(jobId, image, imageIndex) {
  const mimeType = image.mimeType || "image/png";
  if (!/^image\/(png|jpeg|webp)$/.test(mimeType)) throw new Error("网页生图结果格式无效");
  const bytes = base64ToBytes(image.base64);
  const metadata = {
    imageIndex,
    fileName: `result-${imageIndex + 1}.${mimeType === "image/jpeg" ? "jpg" : mimeType.slice(6)}`,
    mimeType,
    byteLength: bytes.byteLength,
    sha256: await sha256Hex(bytes.buffer)
  };
  const ticket = await teamWebWorkerRequest(`/jobs/${jobId}/result-storage-upload`, {
    method: "POST", body: JSON.stringify(metadata)
  });
  const upload = await fetch(ticket.uploadUrl, {
    method: "PUT", headers: { "Content-Type": mimeType }, body: bytes
  });
  if (!upload.ok) throw new Error(`对象存储上传返回 HTTP ${upload.status}`);
  await teamWebWorkerRequest(`/jobs/${jobId}/result-storage-complete`, {
    method: "POST", body: JSON.stringify({ ...metadata, uploadId: ticket.uploadId, eTag: upload.headers.get("Etag") || "" })
  });
}
async function clearActiveTeamWebJob(closeTab = true, expected) {
  if (!expected || activeTeamWebJobs.get(expected.job.id) !== expected) return;
  const key = activeTeamWebKey(expected);
  if (key) {
    browserTaskMessages.delete(key);
    resumedBrowserUrls.delete(key);
    browserRecoveryReloadedAt.delete(key);
    await saveBrowserTaskMessages();
    await removeActiveScope(key);
    if (closeTab) await tabRegistry.hibernate(key).catch(() => void 0);
  }
  if (activeTeamWebJobs.get(expected.job.id) !== expected) return;
  activeTeamWebJobs.delete(expected.job.id);
  teamWebDeliveries.delete(expected.job.id);
  await saveActiveTeamWebJobs();
  if (browserTaskMessages.size === 0) await chrome.alarms.clear(BROWSER_RESULT_RECOVERY_ALARM);
}
async function failActiveTeamWebJob(reason, detail, expected) {
  if (!expected || activeTeamWebJobs.get(expected.job.id) !== expected) return;
  const job = expected.job;
  if (!job) return;
  await teamWebWorkerRequest(`/jobs/${job.id}/fail`, {
    method: "POST",
    body: JSON.stringify({ error: detail || "网页生图执行失败" })
  }).catch(() => void 0);
  if (activeTeamWebJobs.get(expected.job.id) !== expected) return;
  if (["login_required", "verification_required", "usage_limited"].includes(reason)) {
    await chrome.storage.local.set({ pixelFlowTeamWebWorkerEnabled: false });
  }
  await clearActiveTeamWebJob(true, expected);
}
async function completeActiveTeamWebJob(message) {
  const active = activeTeamWebJobs.get(message.taskId);
  if (!active || active.job.id !== message.taskId) return;
  return singleFlight(teamWebDeliveries, active.job.id, () => deliverTeamWebJob(message, active)).catch(async (error) => {
    const status = Number(error?.status);
    const retryable = !Number.isFinite(status) || status === 429 || status >= 500;
    if (!retryable) {
      await failActiveTeamWebJob("delivery_error", typeof error?.message === "string" ? error.message : String(error), active);
      return;
    }
    if (activeTeamWebJobs.get(active.job.id) !== active) return;
    active.phase = "delivering";
    active.deliveryError = typeof error?.message === "string" ? error.message : String(error);
    await saveActiveTeamWebJobs();
    scheduleBrowserResultRecoveryAlarm();
    await teamWebWorkerRequest(`/jobs/${active.job.id}/heartbeat`, {
      method: "POST",
      body: JSON.stringify({ phase: "delivering" })
    }).catch(() => void 0);
  });
}
async function deliverTeamWebJob(message, active) {
  if (!active || !Array.isArray(message.images) || message.images.length === 0) throw new Error("网页任务已结束，但没有取得生成图片");
  const generatedAt = Date.now();
  const generationStartedAt = active.generationStartedAt ?? active.submittedAt ?? active.startedAt;
  await teamWebWorkerRequest(`/jobs/${active.job.id}/generated`, {
    method: "POST",
    body: JSON.stringify({ generationStartedAt, generatedAt, generationDurationMs: Math.max(0, generatedAt - generationStartedAt) })
  });
  active.phase = "delivering";
  await saveActiveTeamWebJobs();
  if (active.job.resultDelivery === "bundle") {
    // Both bundle endpoints belonged to the retired Cloudflare staging relay.
    // Any legacy bundle task claimed by a direct worker must use taskbox
    // storage, independent of the combined result size.
    await teamWebWorkerRequest(`/jobs/${active.job.id}/use-storage`, { method: "POST" });
    await Promise.all(message.images.map((image, imageIndex) => uploadTeamWebStorageResult(active.job.id, image, imageIndex)));
    await teamWebWorkerRequest(`/jobs/${active.job.id}/result-storage-finalize`, {
      method: "POST",
      body: JSON.stringify({ resultCount: message.images.length })
    });
  } else if (active.job.resultDelivery === "storage") {
    await Promise.all(message.images.map((image, imageIndex) => uploadTeamWebStorageResult(active.job.id, image, imageIndex)));
    await teamWebWorkerRequest(`/jobs/${active.job.id}/result-storage-finalize`, {
      method: "POST", body: JSON.stringify({ resultCount: message.images.length })
    });
  } else {
    for (let imageIndex = 0; imageIndex < message.images.length; imageIndex += 1) {
      await uploadTeamWebImage(active.job.id, message.images[imageIndex], "result-chunks", imageIndex, `result-${imageIndex + 1}.png`);
    }
  }
  if (active.job.resultDelivery === "chunks") await teamWebWorkerRequest(`/jobs/${active.job.id}/complete`, {
    method: "POST", body: JSON.stringify({ resultCount: message.images.length })
  });
  const preview = await createTeamPreview(message.images[0]).catch(() => null);
  if (preview) await uploadTeamWebImage(active.job.id, preview, "preview-chunks", 0, "preview-1.jpg").catch(() => void 0);
  await clearActiveTeamWebJob(true, active);
  await updateScheduler(async () => void 0);
  setTimeout(() => void teamWebWorkerTick(), 1e3);
}
async function handleTeamWebPageTaskMessage(message, senderTab) {
  await teamWebWorkerReady;
  const active = activeTeamWebJobs.get(message.taskId);
  if (message.projectId !== TEAM_WEB_PROJECT_ID || message.taskId !== active?.job.id) return false;
  const key = activeTeamWebKey(active);
  if (!key || !tabRegistry.ownsTab(key, senderTab?.id)) return false;
  if (message.type !== "TASK_RESULT" && teamWebDeliveries.has(message.taskId)) return true;
  const provider = asWebProvider(active.job.webProvider);
  if (isStudio(provider) && message.studioRun !== active.job.id) return false;
  const conversationUrl = resolveBrowserTaskConversationUrl(message, senderTab?.url, provider);
  if (conversationUrl) {
    tabRegistry.updateConversation(key, conversationUrl, provider);
    active.conversationUrl = conversationUrl;
  }
  if (message.type === "TASK_STATUS") {
    const pending = browserTaskMessages.get(key);
    const phase = message.status === "generating" ? "submitted" : message.status;
    if (pending) {
      browserTaskMessages.set(key, { ...pending, ...(provider==="gemini" && conversationUrl ? {expectedConversationUrl:conversationUrl} : {}), ...studioProgress(message), phase, submittedAt: phase === "submitted" ? pending.submittedAt ?? Date.now() : pending.submittedAt });
      await saveBrowserTaskMessages();
    }
    if (activeTeamWebJobs.get(active.job.id) !== active) return true;
    active.phase = phase;
    if (phase === "submitted") {
      active.submittedAt ??= Date.now();
      active.generationStartedAt ??= Date.now();
    }
    await saveActiveTeamWebJobs();
    await teamWebWorkerRequest(`/jobs/${active.job.id}/heartbeat`, { method: "POST", body: JSON.stringify({ phase: active.phase }) }).catch(() => void 0);
    if (message.status === "manual_action") {
      await teamWebWorkerRequest("/heartbeat", { method: "POST", body: JSON.stringify({ state: "needs_action", detail: message.detail || "请在执行机完成 ChatGPT 手动发送" }) }).catch(() => void 0);
    }
    return true;
  }
  if (message.type === "TASK_RESULT") {
    const expected = active;
    await completeActiveTeamWebJob(message).catch(async (error) => {
      await failActiveTeamWebJob("delivery_error", error instanceof Error ? error.message : String(error), expected);
    });
    return true;
  }
  if (message.type === "TASK_ERROR") {
    if (teamWebDeliveries.has(message.taskId)) return true;
    await failActiveTeamWebJob(message.reason, message.detail, active);
    return true;
  }
  return false;
}
async function startActiveTeamWebJob(active) {
  if (!active) return;
  const key = activeTeamWebKey(active);
  const waitMs = Math.max(0, BROWSER_LAUNCH_GAP_MS - (Date.now() - lastBrowserLaunchAt));
  if (waitMs) await new Promise((resolve) => setTimeout(resolve, waitMs));
  lastBrowserLaunchAt = Date.now();
  const images = await downloadTeamWebInputs(active.job);
  const provider = asWebProvider(active.job.webProvider);
  const mapped = await tabRegistry.launch(key, active.conversationUrl, provider);
  if (provider === "gemini" && activeTeamWebJobs.get(active.job.id) !== active) {
    if (tabRegistry.ownsTab(key, mapped.tabId)) await tabRegistry.hibernate(key);
    return;
  }
  void prepareSilentTab(mapped.tabId,provider,true).catch(()=>{});
  await rememberActiveTab(key, mapped.tabId);
  if (provider === "gemini") {
    await waitForGeminiPage(chrome.tabs, mapped.tabId, { projectId: TEAM_WEB_PROJECT_ID, taskId: active.job.id });
    if (activeTeamWebJobs.get(active.job.id) !== active || !tabRegistry.ownsTab(key, mapped.tabId)) return;
  } else await waitForTabReady(mapped.tabId);
  await prepareSilentTab(mapped.tabId,provider);
  const message = {
    type: "EXECUTE_IN_CHATGPT",
    browserProvider: provider,
    tabId: mapped.tabId,
    studioRun: active.job.id,
    ratio: active.job.ratio ?? "auto",
    projectId: TEAM_WEB_PROJECT_ID,
    taskId: active.job.id,
    expectedConversationUrl: active.conversationUrl,
    prompt: isStudio(provider) ? active.job.prompt : appendAspectRatioPrompt(active.job.prompt, active.job.ratio ?? "auto"),
    images,
    expectsImages: true,
    startedAt: active.startedAt,
    phase: "preparing_tab"
  };
  browserTaskMessages.set(key, recoveryMessage(message));
  await saveBrowserTaskMessages();
  scheduleBrowserResultRecoveryAlarm();
  if (isStudio(provider)) return connectStudio(mapped.tabId, message);
  if (provider === "gemini") return sendWithCurrentGeminiAdapter(chrome.tabs, chrome.scripting, mapped.tabId, message);
  await sendWithCurrentChatGptAdapter(chrome.tabs, chrome.scripting, mapped.tabId, message, {
    refreshTab: message.phase === "preparing_tab" && tabRegistry.canReloadTab(key, mapped.tabId)
      ? () => reloadTabAndWait(mapped.tabId)
      : undefined
  });
}
async function teamWebWorkerTick() {
  if (teamWebTickPromise) return teamWebTickPromise;
  teamWebTickPromise = teamWebWorkerTickOnce().finally(() => { teamWebTickPromise = undefined; });
  return teamWebTickPromise;
}
async function teamWebWorkerTickOnce() {
  await Promise.all([schedulerReady, teamWebWorkerReady]);
  const settings = await teamWebWorkerSettings();
  if (!settings.enabled || !settings.relayUrl || !settings.deviceToken || !settings.workerId) {
    await chrome.alarms.clear(TEAM_WEB_WORKER_ALARM);
    return;
  }
  scheduleTeamWebWorkerAlarm();
  for (const expected of [...activeTeamWebJobs.values()]) {
    let remote;
    try {
      remote = await teamWebWorkerRequest(`/jobs/${expected.job.id}/status`);
    } catch (error) {
      const status = Number(error?.status);
      if ([404, 409, 410].includes(status)) {
        await clearActiveTeamWebJob(true, expected);
        await updateScheduler(async () => void 0);
        return;
      }
    }
    if (remote && ["completed", "failed", "canceled"].includes(remote.status)) {
      await clearActiveTeamWebJob(true, expected);
      await updateScheduler(async () => void 0);
      return;
    }
    const key = activeTeamWebKey(expected);
    const provider = asWebProvider(expected.job.webProvider);
    if (!browserTaskMessages.has(key) && (isStudio(provider) || !concreteBrowserConversationUrl(expected.conversationUrl, provider))) {
      await failActiveTeamWebJob("worker_interrupted", "网页生图机在确认结果前被中断，未自动重复提交", expected);
      continue;
    }
    // An active adapter already owns this job. A missing URL is not permission to submit twice.
    await teamWebWorkerRequest(`/jobs/${expected.job.id}/heartbeat`, { method: "POST", body: JSON.stringify({ phase: expected.phase }) }).catch(() => void 0);
  }
  let localBrowserRunning = 0;
  const localPlatforms = new Set();
  for (const key of queue.running) {
    const mode=await taskGenerationMode(key);
    if (isLocalWebMode(mode)) { localBrowserRunning += 1; localPlatforms.add(mode); }
  }
  while (activeTeamWebJobs.size + localBrowserRunning < TEAM_WEB_MAX_CONCURRENCY) {
    const platforms = settings.platforms.filter(p => !isStudio(p) || (!localPlatforms.has(p) && ![...browserTaskMessages.values()].some(m => m.browserProvider === p)));
    if (!platforms.length) break;
    const claimed = await teamWebWorkerRequest("/claim", { method: "POST", body: JSON.stringify({ supportsBundle: true, supportsStorage: true, webProviders: platforms }) });
    if (!claimed.job || activeTeamWebJobs.has(claimed.job.id)) break;
    const expected = { job: claimed.job, startedAt: Date.now(), phase: "claimed" };
    activeTeamWebJobs.set(expected.job.id, expected);
    await saveActiveTeamWebJobs();
    if (!platforms.includes(claimed.job.webProvider ?? "chatgpt")) {
      await failActiveTeamWebJob("platform_mismatch", "任务平台与本机接单设置不符", expected);
      break;
    }
    await startActiveTeamWebJob(expected).catch(async (error) => {
      await failActiveTeamWebJob("start_error", error instanceof Error ? error.message : String(error), expected);
    });
  }
}
async function finalizeTeamGatewayJob(jobId, images) {
  try {
    const preview = images[0] ? await createTeamPreview(images[0]) : null;
    if (preview) {
      const job = await teamGatewayRequest(`/jobs/${jobId}`);
      if (job.provider === "chatgpt_web") { await teamGatewayRequest(`/jobs/${jobId}/acknowledge`, { method: "POST" }); teamResultDownloads.delete(jobId); return; }
      const totalChunks = Math.max(1, Math.ceil(preview.base64.length / TEAM_GATEWAY_CHUNK_CHARACTERS));
      for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex += 1) {
        await teamGatewayRequest(`/jobs/${jobId}/preview-chunks`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            imageIndex: 0,
            chunkIndex,
            totalChunks,
            name: "preview-1.jpg",
            mimeType: preview.mimeType,
            base64: preview.base64.slice(chunkIndex * TEAM_GATEWAY_CHUNK_CHARACTERS, (chunkIndex + 1) * TEAM_GATEWAY_CHUNK_CHARACTERS)
          })
        });
      }
    }
  } catch {
  }
  await teamGatewayRequest(`/jobs/${jobId}/acknowledge`, { method: "POST" });
  teamResultDownloads.delete(jobId);
}
async function waitForTeamGatewayJob(jobId, onProgress, currentStatus = "submitted", assertActive) {
  let lastDetail;
  while (true) {
    await assertActive?.();
    const job = await readTeamGatewayJob(jobId, async () => {
      await assertActive?.();
      const reconnectDetail = "团队服务暂时不可达，正在自动重连";
      if (reconnectDetail !== lastDetail) { lastDetail = reconnectDetail; await onProgress?.(reconnectDetail, currentStatus); }
    });
    await assertActive?.();
    if (job.status === "completed") {
      await onProgress?.("图片已生成，正在写回画布", "delivering");
      return downloadTeamGatewayImages(job);
    }
    if (job.status === "failed") throw new Error(job.error || "团队生图失败");
    if (job.status === "canceled") throw new Error("团队任务已取消");
    const generated = Boolean(job.generatedAt || job.generated_at);
    const detail = job.detail || (job.status === "queued" ? "等待团队执行机接单" : generated ? "图片已生成，正在回传结果" : "团队执行机处理中");
    const runStatus = job.status === "uploading" ? "uploading" : job.status === "queued" ? "submitted" : generated || /回传|写回/.test(detail) ? "delivering" : "generating";
    currentStatus = runStatus;
    if (detail !== lastDetail) { lastDetail = detail; await onProgress?.(detail, runStatus); }
    await new Promise((resolve) => setTimeout(resolve, 2e3));
  }
}
async function readTeamGatewayJob(jobId, onReconnect) {
  while (true) {
    try {
      const job = await teamGatewayRequest(`/jobs/${jobId}`);
      if (!job?.status || (job.id && job.id !== jobId)) throw new Error("团队任务状态回执无效");
      return { ...job, id: jobId };
    } catch (error) {
      if (!(error instanceof TeamGatewayUnavailable)) throw error;
      await onReconnect?.(error);
      await new Promise(resolve => setTimeout(resolve, Math.max(2000, error.retryAfterMs)));
    }
  }
}
async function recoverTeamTaskResult(projectId, taskId, requestedJobId) {
  const project = await projectRepository.loadProject(projectId);
  const task = project?.graph.nodes.find((node) => node.id === taskId && node.kind === "task");
  if (!project || !task || !["team", "team_web"].includes(task.generationMode)) throw new Error("找不到团队生图任务");
  const run = await taskRunRepository.latest(projectId, taskId);
  const jobId = requestedJobId || run?.providerJobId;
  if (!jobId) throw new Error("没有可恢复的云端任务");
  const existingResults = project.graph.edges.filter(
    (edge) => edge.source === taskId && edge.kind === "output"
  );
  if (existingResults.length > 0 && (run ? run.status === "completed" : task.status === "completed")) {
    return { recovered: false, existingResults: existingResults.length };
  }
  const job = await teamGatewayRequest(`/jobs/${jobId}`);
  if (job.status !== "completed") throw new Error(job.error || `云端任务尚未完成：${job.status}`);
  const images = await downloadTeamGatewayImages(job);
  if (!images.length) throw new Error("云端任务没有可恢复的图片");
  await startTaskRun(projectId, taskId);
  await persistAndBroadcast({ type: "TASK_STATUS", projectId, taskId, status: "generating", runStatus: "delivering", detail: "正在恢复云端结果", apiJobId: jobId });
  await persistAndBroadcast({ type: "TASK_RESULT", projectId, taskId, images, responseText: "" });
  await finalizeTeamGatewayJob(jobId, images).catch(() => {});
  return { recovered: true, resultCount: images.length, jobId };
}
async function prepareTaskRequest(project, taskId, task) {
  const inputs = getTaskInputs(project.graph, taskId);
  const images = await Promise.all(inputs.flatMap((input) => {
    if (input.node.kind !== "image" && input.node.kind !== "result") return [];
    const assetNode = input.node;
    return [projectRepository.loadAsset(assetNode.assetId).then(async (blob) => {
      if (!blob) throw new Error(`找不到参考图片：${assetNode.assetId}`);
      return {
        name: `${input.label}.${blob.type.split("/")[1] || "png"}`,
        mimeType: blob.type || "image/png",
        base64: bytesToBase64(await blob.arrayBuffer())
      };
    })];
  }));
  const ratio = task.aspectRatio ?? "auto";
  return {
    prompt: appendAspectRatioPrompt(task.prompt, ratio),
    ratio,
    images
  };
}
async function executeApiTask(projectId, taskId, project, task) {
  const key = createTaskScopeKey(projectId, taskId);
  try {
    const model = task.apiImageModel === "gpt-image-2.5-sunburst" ? "gpt-image-2.5-sunburst" : task.apiImageModel === "gpt-image-2.5-flare" ? "gpt-image-2.5-flare" : "gpt-image-2";
    const storageKey = model === "gpt-image-2.5-sunburst" ? "pixelFlowSunburstApiKey" : model === "gpt-image-2.5-flare" ? "pixelFlowFlareApiKey" : "pixelFlowApiKey";
    const storedKeys = await chrome.storage.local.get(storageKey);
    const apiKey = storedKeys[storageKey];
    if (typeof apiKey !== "string" || !apiKey.trim()) {
      throw new Error(`请先点击顶部“API 设置”并保存 ${model} API Key`);
    }
    const request = await prepareTaskRequest(project, taskId, task);
    let jobId = task.apiJobId;
    if (!jobId) {
      await persistAndBroadcast({ type: "TASK_STATUS", projectId, taskId, status: "sending", detail: void 0 });
      const submitted = await apiWorkerRequest("/jobs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          apiKey,
          model,
          ...request
        })
      });
      jobId = submitted.id;
    }
    await persistAndBroadcast({ type: "TASK_STATUS", projectId, taskId, status: "generating", detail: void 0, apiJobId: jobId });
    scheduleApiRecoveryAlarm();
    const images = await waitForApiWorkerJob(jobId);
    const handled = await updateScheduler(async () => {
      if (!queue.running.includes(key)) return false;
      await persistAndBroadcast({ type: "TASK_RESULT", projectId, taskId, images, responseText: "" });
      queue = complete(queue, key);
      pendingScopes.delete(key);
      await removeActiveScope(key);
      return true;
    });
    if (!handled) return;
    void apiWorkerRequest(`/jobs/${jobId}`, { method: "DELETE" }).catch(() => {});
    await chrome.notifications.create(createTaskNotificationId(projectId, taskId), {
      type: "basic",
      iconUrl: chrome.runtime.getURL("icon.svg"),
      title: "API 生图完成",
      message: `已生成 ${images.length} 张图片`
    });
  } catch (error) {
    const handled = await updateScheduler(async () => {
      if (!queue.running.includes(key)) return false;
      queue = fail(queue, key, "api_error");
      pendingScopes.delete(key);
      await removeActiveScope(key);
      return true;
    });
    if (!handled) return;
    await persistAndBroadcast({
      type: "TASK_ERROR",
      projectId,
      taskId,
      reason: "api_error",
      detail: error instanceof Error ? error.message : "API 生图失败"
    });
  }
}
async function executeTeamTask(projectId, taskId, project, task) {
  const key = createTaskScopeKey(projectId, taskId);
  let expectedRunId;
  const isCurrent = async () => {
    if (!queue.running.includes(key)) return false;
    const record = await database.runs.get(expectedRunId);
    return Boolean(record && !isTerminalRunStatus(record.status));
  };
  const report = message => persistAndBroadcast({ ...message, expectedRunId });
  try {
    const runs = await taskRunRepository.list(projectId, taskId);
    const run = runs.at(-1);
    if (!run || isTerminalRunStatus(run.status)) throw new Error("找不到可恢复的团队任务运行");
    expectedRunId = run.id;
    await teamGatewaySettings();
    const previousRun = runs.at(-2);
    const submissionRunId = previousRun?.detail === "Invalid task run transition: sending -> uploading" ? previousRun.id : run.id;
    const assertActive = async () => {
      if (!await isCurrent()) throw new Error("团队任务已停止");
    };
    let jobId = task.apiJobId;
    let resumeUpload = false;
    if (jobId && run.status === "uploading") {
      const remoteJob = await readTeamGatewayJob(jobId, assertActive);
      resumeUpload = remoteJob.status === "uploading";
      if (!resumeUpload) {
        await report({ type: "TASK_STATUS", projectId, taskId, status: "generating", runStatus: "submitted", detail: "云端任务已提交，正在恢复进度", apiJobId: jobId });
      }
    }
    if (!jobId || resumeUpload) {
      const request = await prepareTaskRequest(project, taskId, task);
      // Persist the upload phase before the remote job exists. A local transition
      // failure must not strand a new job with no input chunks.
      if (!jobId) await report({
        type: "TASK_STATUS", projectId, taskId,
        status: request.images.length ? "uploading" : "sending",
        detail: request.images.length ? "正在准备上传参考图" : void 0
      });
      scheduleApiRecoveryAlarm();
      const submitted = await submitTeamGatewayJob({
        // TaskRun IDs are globally unique and stable across reload recovery. Keeping
        // this key compact avoids exceeding the taskbox's 128-character limit for
        // batch child task IDs.
        requestId: submissionRunId,
        ...request,
        ...(task.generationMode === "team_web" ? {webProvider:asWebProvider(task.webProvider),prompt:task.prompt} : {}),
        assertActive,
        onReconnect: async () => {
          await assertActive();
          await report({ type: "TASK_STATUS", projectId, taskId, status: "uploading", runStatus: "uploading", detail: "上传回执中断，正在核对原任务并续传", apiJobId: jobId });
        },
        imageModel: task.teamImageModel === "sunburst" ? "sunburst" : "flare",
        provider: task.generationMode === "team_web" ? "chatgpt_web" : "codex_cloud",
      }, jobId, async (createdJobId) => {
        jobId = createdJobId;
        // A local transaction can abort after POST /jobs. Retry only this
        // checkpoint, never job creation. Read back before retrying a lost ack.
        for (let attempt = 0; ; attempt++) {
          await assertActive();
          try {
            await report({
              type: "TASK_STATUS", projectId, taskId,
              status: "uploading", runStatus: "uploading",
              detail: "云端任务已创建，正在上传输入",
              apiJobId: createdJobId
            });
            return;
          } catch (error) {
            const stored = await database.runs.get(expectedRunId);
            if (!stored || isTerminalRunStatus(stored.status)) throw error;
            if (stored.providerJobId === createdJobId) return;
            if (stored.providerJobId || attempt >= 2 || !["AbortError", "TransactionInactiveError", "UnknownError"].includes(error?.name)) throw error;
            await new Promise(resolve => setTimeout(resolve, 250 * 2 ** attempt));
          }
        }
      });
      jobId = submitted.id;
      await report({ type: "TASK_STATUS", projectId, taskId, status: "generating", runStatus: "submitted", detail: "任务已提交，等待执行机接单", apiJobId: jobId });
    }
    scheduleApiRecoveryAlarm();
    const initialStatus = ["generating", "delivering"].includes(run.status) ? run.status : "submitted";
    const images = await waitForTeamGatewayJob(jobId, (detail, runStatus) => report({ type: "TASK_STATUS", projectId, taskId, status: "generating", runStatus, detail, apiJobId: jobId }), initialStatus, assertActive);
    const handled = await updateScheduler(async () => {
      if (!await isCurrent()) return false;
      await report({ type: "TASK_RESULT", projectId, taskId, images, responseText: "" });
      queue = complete(queue, key);
      pendingScopes.delete(key);
      await removeActiveScope(key);
      return true;
    });
    if (!handled) return;
    await finalizeTeamGatewayJob(jobId, images).catch(() => {});
    if (task.generationMode!=="team_web") await chrome.notifications.create(createTaskNotificationId(projectId, taskId), {
      type: "basic",
      iconUrl: chrome.runtime.getURL("icon.svg"),
      title: task.generationMode === "team_web" ? "Team Web 已完成" : "Team Cloud 已完成",
      message: `已生成 ${images.length} 张图片`
    });
  } catch (error) {
    const handled = await updateScheduler(async () => {
      if (!queue.running.includes(key) || (expectedRunId && !await isCurrent())) return false;
      queue = fail(queue, key, "team_error");
      pendingScopes.delete(key);
      await removeActiveScope(key);
      return true;
    });
    if (!handled) return;
    await report({
      type: "TASK_ERROR",
      projectId,
      taskId,
      reason: "team_error",
      detail: error instanceof Error ? error.message : "团队生图失败"
    });
  }
}
async function recoverJimengImage({projectId,taskId,workspace,recordId,assetKey,checkOnly}) {
  await startupRecoveryReady;
  if (!/^\d+$/.test(workspace) || (recordId && !/^[a-z0-9-]{12,64}$/i.test(recordId))) throw Error("即梦记录标识无效");
  const url="https://jimeng.jianying.com/ai-tool/generate?workspace="+workspace;
  const key=createTaskScopeKey(projectId,taskId);
  const taskFor=async()=> (await projectRepository.loadProject(projectId))?.graph.nodes.find(n=>n.id===taskId&&n.generationMode==="jimeng");
  const task=await taskFor();
  const run=await taskRunRepository.latest(projectId,taskId);
  if (!task?.prompt?.trim() || run?.provider!=="jimeng") throw Error("找不到匹配的即梦任务");
  if (checkOnly===true) {
    if (run.status!=="completed" || run.conversationUrl!==url || !task.runCount) throw Error("仅核验同工作区已回传的任务");
  } else if(run.status!=="failed" || (run.conversationUrl && run.conversationUrl!==url) || task.runCount) throw Error("仅支持补取未回传过的失败单图");
  if (!recordId && run.conversationUrl!==url) throw Error("必须提供匹配的即梦记录编号");
  if (assetKey && !/^[a-f0-9]{32}$/i.test(assetKey)) throw Error("原图标识无效");
  const {tab}=await createWebTaskTab(url+"#pixel-flow-result-"+workspace,"jimeng",chrome.tabs);
  const readback={browserProvider:"jimeng",tabId:tab.id,phase:"submitted",recoveryWorkspace:url};
  jimengReadbacks.set(tab.id,readback);
  try {
    void prepareSilentTab(tab.id,"jimeng",true).catch(()=>{});
    await waitForTabReady(tab.id);
    await prepareSilentTab(tab.id,"jimeng");
    const file=await chrome.tabs.sendMessage(tab.id,{type:"FIND_JIMENG_FILE",recordId,assetKey,prompt:task.prompt});
    if (!file?.src) throw Error(file?.error||"未找到即梦图片");
    if (assetKey && !file.src.includes("/"+assetKey+"~")) throw Error("与指定原图不匹配");
    if(!expectedBrowserConversationMatches((await chrome.tabs.get(tab.id)).url,url,"jimeng")) throw Error("即梦工作区已变更");
    const image=await readJimengOriginal(tab.id,file.src,file.method);
    if (checkOnly===true) {
      const project=await projectRepository.loadProject(projectId);
      const results=project?.graph.nodes.filter(n=>n.kind==="result"&&n.taskId===taskId);
      if (results?.length!==1 || (await taskRunRepository.latest(projectId,taskId))?.id!==run.id)
        throw Error("仅核验未变更的单图任务");
      const asset=await database.assets.get(results[0].assetId);
      const digest=await sha256Hex(base64ToBytes(image.base64).buffer);
      return {accepted:true,checkOnly:true,sha256:digest,sameBytes:!!asset&&digest===await sha256Hex(await asset.blob.arrayBuffer()),
        width:image.width,height:image.height,mimeType:image.mimeType,checks:readback.backgroundChecks,method:file.method};
    }
    await updateScheduler(async()=>{
      const current=await taskRunRepository.latest(projectId,taskId);
      const live=await taskFor();
      if (current?.id!==run.id || current.status!=="failed" || live?.prompt!==task.prompt ||
          live.runCount || queue.running.includes(key) || queue.waiting.includes(key)) throw Error("任务已变更，停止恢复");
      await startTaskRun(projectId,taskId);
      await persistAndBroadcast({type:"TASK_RESULT",projectId,taskId,conversationUrl:url,images:[image],responseText:""});
    });
    return {accepted:true,width:image.width,height:image.height,mimeType:image.mimeType};
  } finally {jimengReadbacks.delete(tab.id);await chrome.tabs.remove(tab.id).catch(()=>{});}
}
async function recoverMidjourneyImages(projectId,taskId) {
  await startupRecoveryReady;
  const key=createTaskScopeKey(projectId,taskId);
  const runs=await taskRunRepository.list(projectId,taskId);
  const run=runs.at(-1);
  const url=recoverableMidjourneyUrl(runs);
  if (!url) throw new Error("没有可恢复的 Midjourney 记录");
  const matchesCard=project=>project?.graph.nodes.some(n=>n.id===taskId&&n.generationMode==="midjourney"&&n.conversationUrl===url);
  if (!matchesCard(await projectRepository.loadProject(projectId))) throw new Error("任务已变更，停止恢复");
  const recordId=new URL(url).pathname.split("/")[2];
  // Recovery has no active composer. Load only this job, never a generation form.
  const images=await readMjJobPage(recordId);
  if (images?.length!==4) throw Error("作品页已改变，未取得四张原图");
  await updateScheduler(async()=>{
    const current=await taskRunRepository.latest(projectId,taskId);
    const project=await projectRepository.loadProject(projectId);
    if (!matchesCard(project) || current?.id!==run.id || current.status!==run.status ||
        queue.running.includes(key) || queue.waiting.includes(key))
      throw new Error("任务已变更，停止恢复");
    await startTaskRun(projectId,taskId);
    await persistAndBroadcast({type:"TASK_RESULT",projectId,taskId,conversationUrl:url,images,responseText:""});
  });
}
async function executeTask(projectId, taskId) {
  let geminiTabId;
  const key = createTaskScopeKey(projectId, taskId);
  try {
    const project = await projectRepository.loadProject(projectId);
    const task = project?.graph.nodes.find(
      (node) => node.id === taskId && node.kind === "task"
    );
    if (!project || !task) throw new Error("\u627E\u4E0D\u5230\u672C\u5730\u4EFB\u52A1");
    const latestRun = await taskRunRepository.latest(projectId, taskId);
    const runtime = resolveTaskRuntime(task, latestRun);
    if (latestRun && !runtime.active) throw new Error(`TaskRun已终态：${latestRun.status}`);
    const runtimeTask = { ...task, apiJobId: runtime.providerJobId, conversationUrl: runtime.conversationUrl };
    if (runtimeTask.generationMode === "api") {
      await executeApiTask(projectId, taskId, project, runtimeTask);
      return;
    }
    if (runtimeTask.generationMode === "team" || runtimeTask.generationMode === "team_web") {
      await executeTeamTask(projectId, taskId, project, runtimeTask);
      return;
    }
    if (runtimeTask.apiJobId) {
      await persistAndBroadcast({ type: "TASK_STATUS", projectId, taskId, status: "queued", detail: void 0, clearApiJobId: true });
    }
    const provider = localWebProvider(runtimeTask.generationMode);
    const mapped = await tabRegistry.launch(key, runtimeTask.conversationUrl, provider);
    if (provider === "gemini") {
      geminiTabId = mapped.tabId;
      if (!queue.running.includes(key)) {
        if (tabRegistry.ownsTab(key, geminiTabId)) await tabRegistry.hibernate(key);
        return;
      }
    }
    void prepareSilentTab(mapped.tabId,provider,true).catch(()=>{});
    await rememberActiveTab(key, mapped.tabId);
    await persistAndBroadcast({ type: "TASK_STATUS", projectId, taskId, status: "sending" });
    if (provider === "gemini") await waitForGeminiPage(chrome.tabs, mapped.tabId, { projectId, taskId });
    else await waitForTabReady(mapped.tabId);
    await tabRegistry.assertExpected(mapped.tabId, isStudio(provider) ? undefined : runtimeTask.conversationUrl, provider);
    await prepareSilentTab(mapped.tabId,provider);
    const request = await prepareTaskRequest(project, taskId, runtimeTask);
    if ((isStudio(provider) || provider === "gemini") && (!queue.running.includes(key) || !tabRegistry.ownsTab(key,mapped.tabId))) return;
    const message = {
      type: provider === "gemini" ? "EXECUTE_IN_GEMINI" : "EXECUTE_IN_CHATGPT",
      browserProvider: provider,
      projectId,
      taskId,
      expectedConversationUrl: isStudio(provider) ? undefined : runtimeTask.conversationUrl,
      tabId: mapped.tabId,
      studioRun: latestRun?.id,
      ...(provider==="midjourney" ? {mjAttempt:0,mjStage:"waiting",
        excludedJobs:[...new Set([
          ...[...browserTaskMessages.values()].filter(m=>m.browserProvider==="midjourney").map(m=>m.recordId),
          ...project.graph.nodes.filter(n=>n.generationMode==="midjourney")
            .map(n=>concreteBrowserConversationUrl(n.conversationUrl,"midjourney")?.split("/").at(-1))
        ].filter(Boolean))],
        mjInputIds:getTaskInputs(project.graph,taskId).map(i=>i.node.assetId)} : {}),
      ratio: request.ratio,
      prompt: isStudio(provider) ? task.prompt : request.prompt,
      images: request.images,
      expectsImages: true,
      inputCount: request.images.length,
      startedAt: Date.now(),
      phase: "preparing_tab"
    };
    browserTaskMessages.set(key, recoveryMessage(message));
    await saveBrowserTaskMessages();
    scheduleBrowserResultRecoveryAlarm();
    if (isStudio(provider)) {
      await connectStudio(mapped.tabId, message);
      if (provider==="midjourney") setTimeout(()=>{
        const current=browserTaskMessages.get(key);
        if (current?.studioRun===message.studioRun) void restartMjComposer(key,current).catch(()=>{});
      },16000);
    }
    else if (provider === "gemini") await sendWithCurrentGeminiAdapter(chrome.tabs, chrome.scripting, mapped.tabId, message);
    else await sendWithCurrentChatGptAdapter(chrome.tabs, chrome.scripting, mapped.tabId, message, {
      refreshTab: message.phase === "preparing_tab" && tabRegistry.canReloadTab(key, mapped.tabId)
        ? () => reloadTabAndWait(mapped.tabId)
        : undefined
    });
  } catch (error) {
    const reason = error instanceof ConversationUnavailableError
      ? "conversation_unavailable"
      : error instanceof ChatGptAdapterReconnectError
        ? "adapter_reconnect_failed"
        : "selector_missing";
    const handled = await updateScheduler(async () => {
      if (!queue.running.includes(key)) return false;
      const pending=browserTaskMessages.get(key);
      if (geminiTabId !== undefined && tabRegistry.ownsTab(key, geminiTabId)) await tabRegistry.hibernate(key);
      else if (pending && ["jimeng","midjourney"].includes(pending.browserProvider) && tabRegistry.canReloadTab(key,pending.tabId)) await tabRegistry.hibernate(key);
      queue = fail(queue, key, reason);
      browserTaskMessages.delete(key);
      await saveBrowserTaskMessages();
      pendingScopes.delete(key);
      await removeActiveScope(key);
      return true;
    });
    if (!handled) return;
    await persistAndBroadcast({
      type: "TASK_ERROR",
      projectId,
      taskId,
      reason,
      detail: error instanceof Error ? error.message : "\u4EFB\u52A1\u542F\u52A8\u5931\u8D25"
    });
  }
}
var browserLaunchTimer;
async function startWaitingTasks() {
  const running = new Set(queue.running);
  const state = await chrome.storage.session.get("activeTaskScopes");
  const active = new Map(
    Array.isArray(state.activeTaskScopes) ? state.activeTaskScopes : []
  );
  for (const key of running) {
    if (active.has(key) || browserTaskMessages.has(key)) continue;
    const scope = pendingScopes.get(key);
    if (!scope) continue;
    if (isLocalWebMode(await taskGenerationMode(key))) {
      const waitMs = Math.max(0, BROWSER_LAUNCH_GAP_MS - (Date.now() - lastBrowserLaunchAt));
      if (waitMs) {
        // Never sleep inside schedulerWrites. Let live tabs acknowledge
        // uploads, submission and cancellation throughout the launch gap.
        if (browserLaunchTimer === undefined) {
          browserLaunchTimer = setTimeout(() => {
            browserLaunchTimer = undefined;
            // Re-read the queue instead of launching a possibly canceled key.
            void updateScheduler(async () => {}).catch(error => console.error("Browser launch scheduling failed", error));
          }, waitMs);
        }
        continue;
      }
      lastBrowserLaunchAt = Date.now();
    }
    active.set(key, scope.projectId);
    void executeTask(scope.projectId, scope.taskId);
  }
  await chrome.storage.session.set({ activeTaskScopes: [...active] });
}
async function taskGenerationMode(key) {
  return (await taskSchedulingInfo(key)).mode;
}
async function taskSchedulingInfo(key, projects = new Map()) {
  const scope = pendingScopes.get(key) ?? parseTaskScopeKey(key);
  if (!scope) return { mode: "browser" };
  if (!projects.has(scope.projectId)) projects.set(scope.projectId, await projectRepository.loadProject(scope.projectId));
  const project = projects.get(scope.projectId);
  const task = project?.graph.nodes.find((node) => node.id === scope.taskId && node.kind === "task");
  const mode = normalizedGenerationMode(task?.generationMode);
  const geminiBatch = mode === "gemini" && task?.batchParentTaskId
    ? createTaskScopeKey(scope.projectId, task.batchParentTaskId) : undefined;
  return { mode, geminiBatch };
}
async function advanceQueueByMode() {
  let slots = Math.max(0, MAX_CONCURRENCY - queue.running.length);
  if (!slots || !queue.waiting.length) return;
  const busyStudios = new Set([...activeTeamWebJobs.values()].map(a => a.job.webProvider));
  // Pages can become ready together even with staggered launches. Reserve the composer
  // before launch and derive reservations anew on each pass, including retries.
  const projects = new Map();
  const preparingBatches = new Set();
  let browserRunning = activeTeamWebJobs.size;
  for (const key of queue.running) {
    const { mode: runningMode, geminiBatch } = await taskSchedulingInfo(key, projects);
    if (geminiBatch && !["submitted", "manual_action"].includes(browserTaskMessages.get(key)?.phase)) {
      preparingBatches.add(geminiBatch);
    }
    if (isStudio(runningMode) && !studioHasOwnRecord(browserTaskMessages.get(key))) busyStudios.add(runningMode);
    if (isLocalWebMode(runningMode)) browserRunning += 1;
  }
  const promoted = [];
  const waiting = [];
  for (const key of queue.waiting) {
    if (!slots) {
      waiting.push(key);
      continue;
    }
    const { mode, geminiBatch } = await taskSchedulingInfo(key, projects);
    if (isLocalWebMode(mode) && browserRunning >= MAX_BROWSER_CONCURRENCY) {
      waiting.push(key);
      continue;
    }
    if (isStudio(mode) && busyStudios.has(mode)) { waiting.push(key); continue; }
    if (geminiBatch && preparingBatches.has(geminiBatch)) { waiting.push(key); continue; }
    if (geminiBatch) preparingBatches.add(geminiBatch);
    if (isStudio(mode)) busyStudios.add(mode);
    promoted.push(key);
    slots -= 1;
    if (isLocalWebMode(mode)) browserRunning += 1;
  }
  queue = { ...queue, running: [...queue.running, ...promoted], waiting };
}
async function updateScheduler(work) {
  return schedulerWrites.run("scheduler", async () => {
    await schedulerReady;
    const result = await work();
    await advanceQueueByMode();
    await saveScheduler();
    await startWaitingTasks();
    return result;
  });
}

async function deleteProjectFast(projectId) {
  const project = await projectRepository.loadProject(projectId);
  if (!project) return { deleted: false, taskCount: 0, activeTaskCount: 0, providerCancelCount: 0 };
  const latestRuns = await taskRunRepository.latestByProject(projectId);
  const plan = planProjectDeletion(project, latestRuns);
  const projectKeys = new Set(plan.taskIds.map(taskId => createTaskScopeKey(projectId, taskId)));
  for (const [key, scope] of pendingScopes) if (scope.projectId === projectId) projectKeys.add(key);
  for (const key of browserTaskMessages.keys()) if (parseTaskScopeKey(key)?.projectId === projectId) projectKeys.add(key);

  await updateScheduler(async () => {
    for (const key of projectKeys) {
      queue = cancelTask(queue, key);
      pendingScopes.delete(key);
      browserTaskMessages.delete(key);
      resumedBrowserUrls.delete(key);
      browserRecoveryReloadedAt.delete(key);
    }
    await saveBrowserTaskMessages();
    if (browserTaskMessages.size === 0) await chrome.alarms.clear(BROWSER_RESULT_RECOVERY_ALARM);
    const state = await chrome.storage.session.get(["activeTaskScopes", "activeTaskTabs"]);
    const activeTaskScopes = (Array.isArray(state.activeTaskScopes) ? state.activeTaskScopes : []).filter(entry => Array.isArray(entry) && !projectKeys.has(entry[0]));
    const activeTaskTabs = (Array.isArray(state.activeTaskTabs) ? state.activeTaskTabs : []).filter(entry => Array.isArray(entry) && !projectKeys.has(entry[0]));
    await chrome.storage.session.set({ activeTaskScopes, activeTaskTabs });
    await Promise.allSettled([...projectKeys].map(key => tabRegistry.close(key)));
  });

  await projectRepository.deleteProject(projectId);
  await enqueueProjectProviderCancellations(plan.providerCancellations);
  return {
    deleted: true,
    taskCount: plan.taskIds.length,
    activeTaskCount: plan.activeTaskIds.length,
    providerCancelCount: plan.providerCancellations.length
  };
}

async function reconcileSchedulerSnapshot() {
  await Promise.all([schedulerReady,teamWebWorkerReady]);
  const liveScopes = new Map();
  const interruptedBrowserTasks = [];
  for (const project of await projectRepository.listProjects()) {
    const latestRuns = await taskRunRepository.latestByProject(project.id);
    for (const task of project.graph.nodes) {
      if (task.kind !== "task" || task.upscale) continue;
      const runtime = resolveTaskRuntime(task, latestRuns.get(task.id));
      if (!runtime.active) continue;
      if (isLocalWebMode(task.generationMode) && runtime.status !== "queued" &&
          (isStudio(task.generationMode) ? !browserTaskMessages.get(createTaskScopeKey(project.id,task.id))?.tabId :
            !concreteBrowserConversationUrl(runtime.conversationUrl, localWebProvider(task.generationMode)))) {
        interruptedBrowserTasks.push({ projectId: project.id, taskId: task.id });
        continue;
      }
      liveScopes.set(createTaskScopeKey(project.id, task.id), { projectId: project.id, taskId: task.id });
    }
  }
  queue = reconcileQueue(queue, new Set(liveScopes.keys()));
  pendingScopes = new Map([...liveScopes].filter(([key]) => queue.waiting.includes(key) || queue.running.includes(key)));
  const liveTaskKeys = new Set(liveScopes.keys());
  for (const active of activeTeamWebJobs.values()) liveTaskKeys.add(createTaskScopeKey(TEAM_WEB_PROJECT_ID, active.job.id));
  for (const key of [...browserTaskMessages.keys()]) if (!liveTaskKeys.has(key)) browserTaskMessages.delete(key);
  await saveBrowserTaskMessages();
  tabRegistry.pruneMappings(liveTaskKeys);
  await tabRegistry.closeOrphanedManagedTabs();
  const runningKeys = new Set(queue.running);
  const state = await chrome.storage.session.get(["activeTaskScopes", "activeTaskTabs"]);
  const activeTaskScopes = (Array.isArray(state.activeTaskScopes) ? state.activeTaskScopes : []).filter((entry) => Array.isArray(entry) && runningKeys.has(entry[0]));
  const activeTaskTabs = (Array.isArray(state.activeTaskTabs) ? state.activeTaskTabs : []).filter((entry) => Array.isArray(entry) && runningKeys.has(entry[0]));
  await chrome.storage.session.set({ activeTaskScopes, activeTaskTabs });
  await saveScheduler();
  for (const task of interruptedBrowserTasks) {
    await persistAndBroadcast({
      type: "TASK_ERROR",
      ...task,
      reason: "browser_interrupted",
      detail: "网页任务中断，请先检查平台生成记录，未自动重复提交"
    });
  }
}
async function recoverInterruptedApiTasks() {
  await schedulerReady;
  const interruptedByKey = new Map();
  for (const key of queue.running) {
    const scope = pendingScopes.get(key) ?? parseTaskScopeKey(key);
    if (!scope) continue;
    const project = await projectRepository.loadProject(scope.projectId);
    const task = project?.graph.nodes.find((node) => node.id === scope.taskId && node.kind === "task");
    const runtime = task ? resolveTaskRuntime(task, await taskRunRepository.latest(scope.projectId, scope.taskId)) : void 0;
    if (runtime?.active && ["api", "team", "team_web"].includes(task?.generationMode)) interruptedByKey.set(key, { key, ...scope });
  }
  const recoverableStatuses = new Set(["preparing", "uploading", "sending", "submitted", "generating", "delivering"]);
  for (const project of await projectRepository.listProjects()) {
    const latestRuns = await taskRunRepository.latestByProject(project.id);
    for (const task of project.graph.nodes) {
      if (task.kind !== "task" || task.upscale || !["api", "team", "team_web"].includes(task.generationMode)) continue;
      const runtime = resolveTaskRuntime(task, latestRuns.get(task.id));
      if (!runtime.active || !runtime.status || !recoverableStatuses.has(runtime.status)) continue;
      const key = createTaskScopeKey(project.id, task.id);
      interruptedByKey.set(key, { key, projectId: project.id, taskId: task.id });
    }
  }
  const interrupted = [...interruptedByKey.values()];
  if (interrupted.length === 0) return;
  await updateScheduler(async () => {
    for (const item of interrupted) {
      const project = await projectRepository.loadProject(item.projectId);
      const task = project?.graph.nodes.find((node) => node.id === item.taskId && node.kind === "task");
      const runtime = task ? resolveTaskRuntime(task, await taskRunRepository.latest(item.projectId, item.taskId)) : void 0;
      await removeActiveScope(item.key);
      if (!task || !runtime?.active) {
        queue = cancelTask(queue, item.key);
        pendingScopes.delete(item.key);
        continue;
      }
      if (runtime.providerJobId || task?.generationMode === "team" || task?.generationMode === "team_web") {
        pendingScopes.set(item.key, { projectId: item.projectId, taskId: item.taskId });
        if (!queue.running.includes(item.key) && !queue.waiting.includes(item.key)) queue = enqueue(queue, [item.key]);
        continue;
      }
      queue = queue.running.includes(item.key) ? fail(queue, item.key, "api_interrupted") : cancelTask(queue, item.key);
      pendingScopes.delete(item.key);
      await persistAndBroadcast({
        type: "TASK_ERROR",
        projectId: item.projectId,
        taskId: item.taskId,
        reason: task?.generationMode === "team" || task?.generationMode === "team_web" ? "team_interrupted" : "api_interrupted",
        detail: task?.generationMode === "team" || task?.generationMode === "team_web" ? "团队任务在提交前被扩展重载中断，请重新运行" : "API 任务因扩展重载或后台中断而停止；为避免重复计费，未自动重试。请先检查平台调用记录。"
      });
    }
  });
}
async function reconcileCompletedApiTasks() {
  await schedulerReady;
  let activeApiJobs = 0;
  for (const project of await projectRepository.listProjects()) {
    const latestRuns = await taskRunRepository.latestByProject(project.id);
    for (const task of project.graph.nodes) {
      if (task.kind !== "task" || task.upscale || !["api", "team", "team_web"].includes(task.generationMode)) continue;
      const runtime = resolveTaskRuntime(task, latestRuns.get(task.id));
      const jobId = runtime.providerJobId;
      if (!runtime.active || !jobId) continue;
      if (!queue.running.includes(createTaskScopeKey(project.id, task.id))) continue;
      activeApiJobs += 1;
      let job;
      try {
        job = await (["team", "team_web"].includes(task.generationMode) ? teamGatewayRequest : apiWorkerRequest)(`/jobs/${jobId}`);
      } catch {
        continue;
      }
      if (!["completed", "failed", "canceled"].includes(job.status)) continue;
      const completedImages = job.status === "completed" && ["team", "team_web"].includes(task.generationMode) ? await downloadTeamGatewayImages(job) : job.images || [];
      const key = createTaskScopeKey(project.id, task.id);
      const handled = await updateScheduler(async () => {
        if (!queue.running.includes(key)) return false;
        if (job.status === "completed") {
          await persistAndBroadcast({
            type: "TASK_RESULT",
            projectId: project.id,
            taskId: task.id,
            images: completedImages,
            responseText: ""
          });
          queue = complete(queue, key);
        } else {
          await persistAndBroadcast({
            type: "TASK_ERROR",
            projectId: project.id,
            taskId: task.id,
            reason: ["team", "team_web"].includes(task.generationMode) ? "team_error" : "api_error",
            detail: job.error || (["team", "team_web"].includes(task.generationMode) ? "团队生图失败" : "API 生图失败")
          });
          queue = fail(queue, key, ["team", "team_web"].includes(task.generationMode) ? "team_error" : "api_error");
        }
        pendingScopes.delete(key);
        await removeActiveScope(key);
        return true;
      });
      if (!handled) continue;
      activeApiJobs -= 1;
      if (task.generationMode === "team" || task.generationMode === "team_web") {
        void teamGatewayRequest(`/jobs/${jobId}/acknowledge`, { method: "POST" }).then(() => teamResultDownloads.delete(jobId)).catch(() => {});
      } else {
        void apiWorkerRequest(`/jobs/${jobId}`, { method: "DELETE" }).catch(() => {});
      }
      if (job.status === "completed" && task.generationMode!=="team_web") {
        await chrome.notifications.create(createTaskNotificationId(project.id, task.id), {
          type: "basic",
          iconUrl: chrome.runtime.getURL("icon.svg"),
          title: task.generationMode === "team_web" ? "Team Web 已完成" : task.generationMode === "team" ? "Team Cloud 已完成" : "API Key 已完成",
          message: `已生成 ${completedImages.length} 张图片`
        });
      }
    }
  }
  if (activeApiJobs === 0) await chrome.alarms.clear(API_RECOVERY_ALARM);
}
function studioProgress(message) {
  if (message.browserProvider === "gemini" && Number.isInteger(message.previousResponseCount)) {
    return {previousResponseCount:message.previousResponseCount,previousImages:message.previousImages};
  }
  if (!isStudio(message.browserProvider)) return {};
  return { ...(message.mjAttempt!==undefined ? {mjStage:message.mjStage} : {}),
    baseline:message.baseline, recordId:message.recordId, expectedCount:message.expectedCount, initialWorkspace:message.initialWorkspace,
    collectingOriginals:message.collectingOriginals===true };
}
async function handlePageTaskMessage(message, senderTab) {
  if (message.projectId === TEAM_WEB_PROJECT_ID) return handleTeamWebPageTaskMessage(message, senderTab);
  await schedulerReady;
  const key = createTaskScopeKey(message.projectId, message.taskId);
  const project = await projectRepository.loadProject(message.projectId);
  const task = project?.graph.nodes.find((node) => node.id === message.taskId && node.kind === "task");
  const provider = localWebProvider(task?.generationMode);
  const ownsTab = tabRegistry.ownsTab(key, senderTab?.id);
  if (isStudio(provider) && (!ownsTab || !message.studioRun || message.studioRun !== browserTaskMessages.get(key)?.studioRun)) return false;
  if (message.studioRun && message.browserProvider !== provider) return false;
  if (!ownsTab) {
    // After an extension reload, the in-memory tab mapping can be gone while
    // the persisted run still points at the same ChatGPT conversation. Accept
    // only a message from that exact conversation and restore the mapping.
    const run = task ? await taskRunRepository.latest(message.projectId, message.taskId) : void 0;
    const expectedUrl = concreteBrowserConversationUrl(run?.conversationUrl ?? task?.conversationUrl, provider);
    if (!task || !run || isTerminalRunStatus(run.status) || !senderTab?.id || !expectedUrl || !expectedBrowserConversationMatches(senderTab.url, expectedUrl, provider)) return false;
    tabRegistry.map(key, senderTab.id, senderTab.url, provider);
  }
  const conversationUrl = resolveBrowserTaskConversationUrl(message, senderTab?.url, provider);
  if (conversationUrl && provider!=="midjourney") {
    tabRegistry.updateConversation(key, conversationUrl, provider);
  }
  const handled = await updateScheduler(async () => {
    if (!queue.running.includes(key)) {
      // A result can arrive after session queue state was lost on extension
      // reload. Persist the terminal message once the run itself is verified;
      // status updates still require a live scheduler slot to avoid duplicate
      // submissions.
      if (message.type !== "TASK_RESULT" && message.type !== "TASK_ERROR") return false;
      const run = await taskRunRepository.latest(message.projectId, message.taskId);
      if (!run || isTerminalRunStatus(run.status)) return false;
    }
    const recoveryMessageState = browserTaskMessages.get(key);
    if (isStudio(provider) && message.studioRun !== recoveryMessageState?.studioRun) return false;
    if (isStudio(provider) && recoveryMessageState &&
        studioClaimConflict(browserTaskMessages.values(),recoveryMessageState,message,conversationUrl))
      throw Error("作品已属于其他任务或工作区已切换，未写入画布");
    if (provider==="midjourney") {
      if (!recoveryMessageState || !acceptsMjEvent(recoveryMessageState,message)) return false;
      if (conversationUrl) tabRegistry.updateConversation(key,conversationUrl,provider);
    }
    if (message.type === "TASK_ERROR" && recoveryMessageState?.phase === "submitted" && !message.recovery) {
      return true;
    }
    if (message.type === "TASK_STATUS") {
      const pendingMessage = browserTaskMessages.get(key);
      if (pendingMessage?.phase === "submitted" && ["preparing_tab", "uploading", "sending"].includes(message.status)) {
        return true;
      }
      if (pendingMessage) {
        const phase = message.status === "generating" || message.mjStage==="dispatch" ? "submitted" : message.status;
        browserTaskMessages.set(key, {
          ...pendingMessage,
          ...(provider==="gemini" && conversationUrl ? {expectedConversationUrl:conversationUrl} : {}),
          ...studioProgress(message),
          ...(provider==="jimeng" && message.recordId && conversationUrl ? {recoveryWorkspace:conversationUrl} : {}),
          phase,
          submittedAt: phase === "submitted" ? pendingMessage.submittedAt ?? Date.now() : pendingMessage.submittedAt
        });
        await saveBrowserTaskMessages();
      }
    }
    await persistAndBroadcast({ ...message, conversationUrl });
    if (message.type === "TASK_RESULT") {
      queue = complete(queue, key);
    } else if (message.type === "TASK_ERROR") {
      queue = fail(queue, key, message.reason);
    } else {
      return true;
    }
    if (message.type === "TASK_RESULT" || message.type === "TASK_ERROR") {
      if (message.type==="TASK_ERROR" && (isStudio(provider) || provider==="gemini")) await tabRegistry.hibernate(key);
      pendingScopes.delete(key);
      browserTaskMessages.delete(key);
      resumedBrowserUrls.delete(key);
      browserRecoveryReloadedAt.delete(key);
      await saveBrowserTaskMessages();
      if (browserTaskMessages.size === 0) await chrome.alarms.clear(BROWSER_RESULT_RECOVERY_ALARM);
      await removeActiveScope(key);
    }
    return true;
  });
  if (!handled) return false;
  if (message.type === "TASK_RESULT") {
    await tabRegistry.hibernate(key);
  }
  return true;
}
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  void (async () => {
    await schedulerReady;
    const observedUrl = changeInfo.url ?? tab.url;
    if (changeInfo.status === "loading" || changeInfo.url) {
      const scope=tabRegistry.taskForTab(tabId);
      const pending=scope && browserTaskMessages.get(scope);
      if(pending && pending.tabId===tabId && pending.browserProvider!=="chatgpt"){
        void prepareSilentTab(tabId,pending.browserProvider,true).catch(()=>{});
      }
    }
    if (!observedUrl?.startsWith("https://chatgpt.com/") || changeInfo.status !== "complete" && !changeInfo.url) return;
    const key = tabRegistry.taskForTab(tabId);
    const message = key ? browserTaskMessages.get(key) : void 0;
    if (!key || !message || resumedBrowserUrls.get(key) === observedUrl) return;
    if (observedUrl.includes("?prompt=")) {
      if (changeInfo.status !== "complete") return;
      resumedBrowserUrls.set(key, observedUrl);
      await chrome.scripting.executeScript({
        target: { tabId },
        world: "MAIN",
        func: () => document.querySelector('[data-testid="send-button"], #composer-submit-button, button[aria-label*="Send" i], button[aria-label*="发送"]')?.click()
      });
      return;
    }
    if (!/^https:\/\/chatgpt\.com\/c\/[^/]+\/?$/.test(observedUrl) || message.phase !== "submitted") return;
    const resumedMessage = { ...message, expectedConversationUrl: observedUrl };
    resumedBrowserUrls.set(key, observedUrl);
    tabRegistry.updateConversation(key, observedUrl);
    browserTaskMessages.set(key, resumedMessage);
    await saveBrowserTaskMessages();
    const active = [...activeTeamWebJobs.values()].find(candidate => key === activeTeamWebKey(candidate));
    if (active) {
      active.conversationUrl = observedUrl;
      await saveActiveTeamWebJobs();
    } else {
      await persistAndBroadcast({ type: "TASK_STATUS", projectId: message.projectId, taskId: message.taskId, status: "generating", conversationUrl: observedUrl });
    }
    if (!await probeAdapter(chrome.tabs, tabId, resumedMessage)) {
      await chrome.scripting.executeScript({ target: { tabId }, files: ["contentScript.js"] });
    }
    await chrome.tabs.sendMessage(tabId, { ...resumedMessage, type: "RESUME_CHATGPT_RESULT", images: [] });
  })().catch(() => {});
});
chrome.runtime.onMessage.addListener((raw, sender, sendResponse) => {
  if (raw?.type==="WEB_IMG_WAIT") {
    const key=tabRegistry.taskForTab(sender.tab?.id);
    const task=key ? browserTaskMessages.get(key) : jimengReadbacks.get(sender.tab?.id);
    if (!validSilentWait(raw.ms,sender,task)) return false;
    task.backgroundChecks=(task.backgroundChecks||0)+1;
    task.lastCheck=Date.now();
    if (task.browserProvider==="jimeng" && task.phase==="submitted") {
      const url=concreteBrowserConversationUrl(sender.url,"jimeng");
      if (url && !task.recoveryWorkspace && (task.recordId || (!task.baseline?.length && !task.initialWorkspace))) {
        task.recoveryWorkspace=url;
        if (task.recordId && queue.waiting.length) void updateScheduler(saveBrowserTaskMessages);
      }
      if (url===task.recoveryWorkspace && Number.isInteger(raw.loaded) && raw.loaded>=0 && raw.loaded<=64) {
        task.loaded=raw.loaded;
        if (Number.isInteger(raw.cards)) task.cards=raw.cards;
      }
    }
    setTimeout(()=>sendResponse({elapsed:true}),raw.ms);
    return true;
  }
  if (raw?.type==="JIMENG_DOWNLOAD") {
    const key=tabRegistry.taskForTab(sender.tab?.id);
    const active=key && browserTaskMessages.get(key);
    if (!active || active.browserProvider!=="jimeng" || !active.recordId || active.recordId!==raw.recordId ||
        active.tabId!==sender.tab?.id || collectingWebImages.has(key) ||
        !expectedBrowserConversationMatches(sender.tab.url,undefined,"jimeng")) return false;
    collectingWebImages.add(key);
    active.downloadMethod=raw.method==="hover"?"hover":"detail";
    void readJimengOriginal(sender.tab.id,raw.src,active.downloadMethod).then(sendResponse,error=>sendResponse({error:String(error)}))
      .finally(()=>collectingWebImages.delete(key));
    return true;
  }
  if (raw?.type==="RECOVER_JIMENG_FILE" && sender.url?.startsWith(chrome.runtime.getURL("index.html"))) {
    void recoverJimengImage(raw).then(sendResponse,error=>sendResponse({error:String(error),accepted:false}));
    return true;
  }
  if (raw?.type === "RECOVER_MJ_IMAGES" && sender.url?.startsWith(chrome.runtime.getURL("index.html"))) {
    void recoverMidjourneyImages(raw.projectId,raw.taskId).then(
      () => sendResponse({accepted:true}), error=>sendResponse({accepted:false,error:String(error)}));
    return true;
  }
  if (raw?.type === "REFRESH_GEMINI_VIEW" && sender.url?.startsWith(chrome.runtime.getURL("index.html"))) {
    void schedulerReady.then(async () => {
      const key = createTaskScopeKey(raw.projectId, raw.taskId);
      const task = browserTaskMessages.get(key);
      const owns = () => task && browserTaskMessages.get(key)?.tabId === task.tabId && tabRegistry.ownsTab(key, task.tabId);
      return refreshGeminiView(chrome.tabs, task, owns);
    }).then(sendResponse, error => sendResponse({ refreshed: false, reason: String(error) }));
    return true;
  }
  if (raw?.type === "WEB_IMG_STATUS" && sender.url?.startsWith(chrome.runtime.getURL("index.html"))) {
    void Promise.all([teamWebWorkerSettings(),teamGatewaySettings().catch(()=>null),schedulerReady,chrome.windows.getLastFocused().catch(()=>null)]).then(([settings,team,,window])=>sendResponse({
      version: 38, mjIndependentViewer:true, mjFastRetryMs:MJ_FAST_RETRY_MS, mjFastRetryLimit:MJ_FAST_RETRY_LIMIT,
      geminiAdapterVersion:GEMINI_ADAPTER_VERSION, geminiBatchUploadLimit:1, nonBlockingWebLaunch:true,
      canvasActive:sender.tab?.active, canvasWindowSelected:window?.id===sender.tab?.windowId, memberConfigured:Boolean(team), paired:Boolean(settings.deviceToken&&settings.workerId),
      webTaskActivations,
      webProgress:[...browserTaskMessages.entries()].filter(([,m])=>["jimeng","midjourney","gemini"].includes(m.browserProvider)).map(([key,m])=>({
        provider:m.browserProvider,taskId:m.taskId,phase:m.phase,inputCount:m.inputCount,recordFound:!!m.recordId,refreshes:m.feedRefreshCount||0,collecting:collectingWebImages.has(key),
        mjStage:m.mjStage,composerRestarts:m.mjAttempt,mjFastChecks:m.mjFastChecks,readbackErrors:m.readbackErrors,startedAt:m.startedAt,submittedAt:m.submittedAt,
        backgroundChecks:m.backgroundChecks||0,lastCheck:m.lastCheck,workspace:m.recoveryWorkspace,loaded:m.loaded,expectedCount:m.expectedCount,cards:m.cards,downloadMethod:m.downloadMethod,originalChecks:m.originalChecks
      })),
      enabled:settings.enabled, platforms:settings.platforms, webJobs:activeTeamWebJobs.size,
      activeTabs:browserTaskMessages.size, running:queue.running.length, waiting:queue.waiting.length
    }));
    return true;
  }
  if (raw?.type === "STUDIO_READY") {
    const key=createTaskScopeKey(raw.projectId,raw.taskId);
    const active=browserTaskMessages.get(key);
    if (!active || !isStudio(active.browserProvider) || !tabRegistry.ownsTab(key,sender.tab?.id) ||
        !active.recordId || active.studioRun!==raw.studioRun || raw.recordId!==active.recordId) return false;
    if (active.mjAttempt!==undefined) {
      if (active.mjAttempt!==raw.mjAttempt || !pinnedMjJob(active)) return false;
      pollMjJob(key,active,"ready");
      // Acknowledge the page signal only. Completion still requires TASK_RESULT.
      sendResponse({accepted:true});
      return true;
    }
    // Download directly into the worker and reuse the normal result transaction.
    const deliver=async()=>{
      const probe=mjProbes.get(key);
      if (probe && await probe) return true;
      if (browserTaskMessages.get(key)!==active || !tabRegistry.ownsTab(key,sender.tab.id)) return false;
      const images=active.browserProvider==="midjourney" ? await midjourneyImages(active.recordId,sender.tab.id)
        : raw.originals;
      if (!Array.isArray(images) || !images.length || images.length!==active.expectedCount ||
          images.some(i=>!i?.base64 || !/^image\/(png|webp|jpeg)$/.test(i.mimeType))) throw new Error("生成记录中的原图不完整");
      return handlePageTaskMessage({...raw,type:"TASK_RESULT",images,browserProvider:active.browserProvider},sender.tab);
    };
    if (mjProbes.has(key) && collectingWebImages.has(key)) {
      void mjProbes.get(key).then(accepted=>sendResponse({accepted}));
      return true;
    }
    if (collectingWebImages.has(key)) return false;
    collectingWebImages.add(key);
    void deliver().then(accepted=>sendResponse({accepted}),error=>sendResponse({accepted:false,error:String(error)}))
      .finally(()=>collectingWebImages.delete(key));
    return true;
  }
  if (raw?.type === "TEAM_WEB_WORKER_SETTINGS_CHANGED") {
    sendResponse({ accepted: true });
    void teamWebWorkerTick();
    return false;
  }
  if (!isExtensionMessage(raw)) return false;
  const message = raw;
  if (message.type === "GET_API_CAPABILITIES") {
    sendResponse({ accepted: true, upscaleVersion: 1, apiModels: ["gpt-image-2", "gpt-image-2.5-sunburst", "gpt-image-2.5-flare"] });
    return false;
  }
  if (message.type === "RECOVER_TEAM_RESULT") {
    void recoverTeamTaskResult(message.projectId, message.taskId, message.jobId).then(
      (result) => sendResponse({ accepted: true, ...result }),
      (error) => sendResponse({ accepted: false, error: error instanceof Error ? error.message : String(error) })
    );
    return true;
  }
  if (message.type === "DELETE_PROJECT") {
    void startupRecoveryReady.then(() => deleteProjectFast(message.projectId)).then(
      result => sendResponse({ accepted: true, ...result }),
      error => sendResponse({ accepted: false, error: error instanceof Error ? error.message : String(error) })
    );
    return true;
  }
  if(message.type==='REGENERATE_UPSCALE_TILE'){
    void startupRecoveryReady.then(()=>updateScheduler(async()=>{
      const childId=await projectWrites.run(message.projectId,()=>upscaleController.regenerateTile(message.projectId,message.taskId,message.tileId));
      await startTaskRun(message.projectId,childId);
      await persistAndBroadcast({type:'TASK_STATUS',projectId:message.projectId,taskId:childId,status:'queued',runStatus:'queued'});
      const key=createTaskScopeKey(message.projectId,childId);pendingScopes.set(key,{projectId:message.projectId,taskId:childId});queue=enqueue(queue,[key]);
    })).then(()=>sendResponse({accepted:true}),error=>sendResponse({accepted:false,error:String(error)}));return true;
  }
  if (message.type === "RUN_TASK" || message.type === "RUN_TASKS") {
    void startupRecoveryReady.then(() => updateScheduler(async () => {
      const taskIds = message.type === "RUN_TASKS" ? [...new Set(message.taskIds)] : [message.taskId];
      const keys = [];
      const expanded=[];
      for(const taskId of taskIds){
        const project=await projectRepository.loadProject(message.projectId);
        const parent=project?.graph.nodes.find(node=>node.id===taskId&&node.kind==='task');
        if(parent?.upscale){
          const existing=await taskRunRepository.latest(message.projectId,taskId);
          if(existing&&!isTerminalRunStatus(existing.status))continue;
          await startTaskRun(message.projectId,taskId);
          try{expanded.push(...await projectWrites.run(message.projectId,()=>upscaleController.prepare(message.projectId,taskId)));}
          catch(error){await persistAndBroadcast({type:'TASK_ERROR',projectId:message.projectId,taskId,reason:'upscale_prepare',detail:String(error)});throw error;}
          await projectWrites.run(message.projectId,()=>upscaleController.finish(message.projectId,taskId));
          await broadcast({type:'TASK_STATUS',projectId:message.projectId,taskId,persisted:true});
        }else expanded.push(taskId);
      }
      for (const taskId of expanded) {
        const key = createTaskScopeKey(message.projectId, taskId);
        await startTaskRun(message.projectId, taskId);
        await persistAndBroadcast({ type: "TASK_STATUS", projectId: message.projectId, taskId, status: "queued", runStatus: "queued", detail: void 0 });
        pendingScopes.set(key, { projectId: message.projectId, taskId });
        keys.push(key);
      }
      queue = enqueue(queue, keys);
    })).then(() => sendResponse({ accepted: true }), (error) => sendResponse({ accepted: false, error: String(error) }));
    return true;
  }
  if (message.type === "CANCEL_TASK") {
    void updateScheduler(async () => {
      const cancelProject=await projectRepository.loadProject(message.projectId);
      const children=cancelProject?.graph.nodes.filter(node=>node.kind==='task'&&node.upscaleParentId===message.taskId).map(node=>node.id)||[];
      for(const cancelId of [message.taskId,...children]){
      const key = createTaskScopeKey(message.projectId, cancelId);
      const activeTeamWebJob = message.projectId === TEAM_WEB_PROJECT_ID ? activeTeamWebJobs.get(cancelId) : void 0;
      if (activeTeamWebJob) await clearActiveTeamWebJob(false, activeTeamWebJob);
      const project = await projectRepository.loadProject(message.projectId);
      const task = project?.graph.nodes.find((node) => node.id === cancelId && node.kind === "task");
      const run = await taskRunRepository.latest(message.projectId, cancelId);
      const providerJobId = run?.providerJobId || task?.apiJobId;
      if (providerJobId) {
        if (["team", "team_web"].includes(task.generationMode)) {
          await cancelTeamGatewayJob(providerJobId).catch(() => void 0);
        } else {
          await apiWorkerRequest(`/jobs/${providerJobId}`, { method: "DELETE" }).catch(() => void 0);
        }
        teamResultDownloads.delete(providerJobId);
      }
      if (run && !isTerminalRunStatus(run.status)) {
        await persistAndBroadcast({ type: "TASK_STATUS", projectId: message.projectId, taskId: cancelId, status: "failed", runStatus: "canceled", detail: "任务已取消" });
      }
      queue = cancelTask(queue, key);
      pendingScopes.delete(key);
      browserTaskMessages.delete(key);
      resumedBrowserUrls.delete(key);
      browserRecoveryReloadedAt.delete(key);
      await saveBrowserTaskMessages();
      if (browserTaskMessages.size === 0) await chrome.alarms.clear(BROWSER_RESULT_RECOVERY_ALARM);
      await removeActiveScope(key);
      await tabRegistry.close(key);
      }
    }).then(() => sendResponse({ accepted: true }), (error) => sendResponse({ accepted: false, error: String(error) }));
    return true;
  }
  if (message.type === "OPEN_TASK_TAB") {
    void Promise.all([projectRepository.loadProject(message.projectId), taskRunRepository.latest(message.projectId, message.taskId)]).then(([project, run]) => {
      const task = project?.graph.nodes.find((node) => node.id === message.taskId && node.kind === "task");
      return tabRegistry.open(
        createTaskScopeKey(message.projectId, message.taskId),
        run?.conversationUrl ?? (task?.kind === "task" ? task.conversationUrl : void 0),
        localWebProvider(task?.kind === "task" ? task.generationMode : void 0)
      );
    });
    sendResponse({ accepted: true });
    return true;
  }
  if (message.type === "CLOSE_TASK_TAB") {
    void tabRegistry.close(createTaskScopeKey(message.projectId, message.taskId));
    sendResponse({ accepted: true });
    return true;
  }
  if (message.type === "DOWNLOAD_ASSET") {
    void projectRepository.loadAsset(message.assetId).then(async (blob) => {
      if (!blob) throw new Error("\u627E\u4E0D\u5230\u9700\u8981\u4E0B\u8F7D\u7684\u56FE\u7247");
      const url = `data:${blob.type || "image/png"};base64,${bytesToBase64(await blob.arrayBuffer())}`;
      await chrome.downloads.download({
        url,
        filename: message.fileName ?? `GPT\u8282\u70B9\u753B\u5E03/${message.assetId}.png`,
        saveAs: true
      });
    });
    sendResponse({ accepted: true });
    return true;
  }
  if ((message.type === "TASK_STATUS" || message.type === "TASK_RESULT" || message.type === "TASK_ERROR") && !message.persisted) {
    void handlePageTaskMessage(message, sender.tab).then((accepted) => sendResponse({ accepted }), (error) => sendResponse({ accepted: false, error: String(error) }));
    return true;
  }
  if (message.type === "SHOW_NOTIFICATION") {
    void chrome.notifications.create(createTaskNotificationId(message.projectId, message.taskId), {
      type: "basic",
      iconUrl: chrome.runtime.getURL("icon.svg"),
      title: message.title,
      message: message.message
    });
  }
  return false;
});
startupRecoveryReady = reconcileSchedulerSnapshot().then(() => recoverInterruptedApiTasks()).then(() => updateScheduler(async () => {
  for(const project of await projectRepository.listProjects())for(const parent of project.graph.nodes){
    if(parent.kind!=='task'||!parent.upscale?.plan)continue;
    const run=await taskRunRepository.latest(project.id,parent.id);
    if(!run||isTerminalRunStatus(run.status))continue;
    for(const tile of parent.upscale.plan.tiles){
      const child=project.graph.nodes.find(n=>n.id===tile.taskId&&n.kind==='task');
      if(tile.resultAssetId||!child||['completed','failed','manual_action'].includes(child.status))continue;
      const key=createTaskScopeKey(project.id,child.id);
      await startTaskRun(project.id,child.id);pendingScopes.set(key,{projectId:project.id,taskId:child.id});queue=enqueue(queue,[key]);
    }
    await projectWrites.run(project.id,()=>upscaleController.finish(project.id,parent.id));
  }
})).catch(error => { console.error("Pixel Flow startup recovery failed; allowing new tasks to start", error); });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === API_RECOVERY_ALARM) void reconcileCompletedApiTasks();
  if (alarm.name === BROWSER_RESULT_RECOVERY_ALARM) void reconcileBrowserTaskResults();
  if (alarm.name === TEAM_WEB_WORKER_ALARM) void teamWebWorkerTick();
  if (alarm.name === PROJECT_PROVIDER_CANCEL_ALARM) void drainProjectProviderCancellations();
});
chrome.notifications.onClicked.addListener((notificationId) => {
  const url = notificationIdToCanvasUrl(notificationId, chrome.runtime.getURL("index.html"));
  void chrome.tabs.create({ url });
});
