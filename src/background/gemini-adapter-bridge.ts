export const GEMINI_ADAPTER_VERSION = 19;

// A live listener can be waiting forever for the background SPA to render.
// Reload only the owned, submitted conversation and resume observation with its old baseline.
export function geminiNeedsRefresh(message:Record<string,unknown>,tab:chrome.tabs.Tab,probe:Record<string,unknown>|undefined,now:number) {
  if (message.phase!=="submitted" || message.browserProvider!=="gemini" || tab.active || tab.status!=="complete" ||
      probe?.downloading || typeof message.submittedAt!=="number" || typeof message.previousResponseCount!=="number" ||
      message.tabId!==tab.id || now-message.submittedAt<40000 || Number(message.feedRefreshCount||0)>=3 ||
      now-Number(message.lastFeedRefresh||-Infinity)<70000) return false;
  const url=tab.url?.split(/[?#]/)[0];
  if(!url || !/^https:\/\/gemini\.google\.com\/app\/[a-z0-9_-]+$/i.test(url)) return false;
  return !message.expectedConversationUrl || message.expectedConversationUrl==="https://gemini.google.com/app" ||
    message.expectedConversationUrl===url;
}

type TaskMessage = { projectId: string; taskId: string; [key: string]: unknown };

const isCurrentAdapter = (value: unknown): boolean =>
  Boolean(value && typeof value === "object" && (value as { adapterVersion?: number }).adapterVersion === GEMINI_ADAPTER_VERSION);

export async function probeGeminiAdapter(
  tabs: typeof chrome.tabs,
  tabId: number,
  message: TaskMessage
): Promise<Record<string, unknown> | undefined> {
  try {
    const state: unknown = await tabs.sendMessage(tabId, {
      type: "CHECK_GEMINI_ADAPTER",
      projectId: message.projectId,
      taskId: message.taskId
    });
    return isCurrentAdapter(state) ? state as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

// The content script waits for the live composer itself. Do not block it on
// unrelated images and scripts that keep the page in the loading state.
export async function waitForGeminiPage(tabs: typeof chrome.tabs, tabId: number, task: TaskMessage) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const tab = await tabs.get(tabId);
    if (tab.status === "complete" && !tab.pendingUrl && tab.url !== "about:blank") return;
    if (tab.url?.startsWith("https://gemini.google.com/app") && await probeGeminiAdapter(tabs, tabId, task)) return;
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  throw new Error("等待 Gemini 任务页就绪超过 30 秒");
}

export async function sendWithCurrentGeminiAdapter(
  tabs: typeof chrome.tabs,
  scripting: typeof chrome.scripting,
  tabId: number,
  message: TaskMessage
): Promise<unknown> {
  if (!await probeGeminiAdapter(tabs, tabId, message)) {
    await scripting.executeScript({ target: { tabId }, files: ["geminiContentScript.js"] });
    if (!await probeGeminiAdapter(tabs, tabId, message)) {
      throw new Error("Gemini 页面脚本重新连接失败，请刷新该标签页后重试");
    }
  }
  return tabs.sendMessage(tabId, { ...message, type: "EXECUTE_IN_GEMINI" });
}

// A rendering tick never launches, reloads, submits, or activates a tab.
export async function refreshGeminiView(
  tabs: Pick<typeof chrome.tabs, "get" | "sendMessage">,
  task: TaskMessage | undefined,
  owns: () => boolean
) {
  if (task?.browserProvider !== "gemini" || typeof task.tabId !== "number" || !owns()) {
    return { refreshed: false, reason: "no_gemini_task" };
  }
  const tab = await tabs.get(task.tabId);
  const url = tab.url?.split(/[?#]/)[0].replace(/\/$/, "");
  const expected = String(task.expectedConversationUrl || "").split(/[?#]/)[0].replace(/\/$/, "");
  if (!owns() || tab.active || tab.id !== task.tabId || !url ||
      !/^https:\/\/gemini\.google\.com\/app(?:\/[\w-]+)?$/.test(url) ||
      (expected && expected !== "https://gemini.google.com/app" && expected !== url)) {
    return { refreshed: false, reason: "not_background_task" };
  }
  return tabs.sendMessage(task.tabId, {
    type: "REFRESH_GEMINI_RENDER", projectId: task.projectId, taskId: task.taskId
  });
}
