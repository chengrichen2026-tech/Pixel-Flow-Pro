export const safeChatGptUrl = (url?: string): string =>
  url?.startsWith("https://chatgpt.com/") ? url : "https://chatgpt.com/";

const comparableChatGptUrl = (url?: string): string => {
  const parsed = new URL(safeChatGptUrl(url));
  const pathname = parsed.pathname.replace(/\/+$/, "") || "/";
  return `${parsed.origin}${pathname}`;
};

export const expectedChatGptConversationMatches = (actualUrl?: string, expectedUrl?: string): boolean =>
  actualUrl?.startsWith("https://chatgpt.com/") === true
  && comparableChatGptUrl(actualUrl) === comparableChatGptUrl(expectedUrl);

export type BrowserProvider = import("../types.ts").WebProvider;

export const isStudio = (provider: BrowserProvider) => provider === "jimeng" || provider === "midjourney";
export const studioHome = (provider: BrowserProvider) => provider === "jimeng"
  ? "https://jimeng.jianying.com/ai-tool/home?type=image" : "https://www.midjourney.com/imagine";

function studioUrl(url: string | undefined, provider: BrowserProvider): string | undefined {
  if (!url) return;
  try {
    const parsed = new URL(url);
    if (parsed.username || parsed.password || parsed.origin !== new URL(studioHome(provider)).origin) return;
    if (provider === "jimeng") {
      const workspace = parsed.searchParams.get("workspace");
      if (/^\/ai-tool\/(?:home|generate)\/?$/.test(parsed.pathname) && workspace && /^\d+$/.test(workspace))
        return parsed.origin + "/ai-tool/generate?workspace=" + workspace;
    } else if (/^\/jobs\/[a-f0-9-]{36}$/.test(parsed.pathname)) return parsed.origin + parsed.pathname;
  } catch { return; }
}

export const safeGeminiUrl = (url?: string): string =>
  url?.startsWith("https://gemini.google.com/app") ? url : "https://gemini.google.com/app";

const comparableGeminiUrl = (url?: string): string => {
  const parsed = new URL(safeGeminiUrl(url));
  const pathname = parsed.pathname.replace(/\/+$/, "") || "/app";
  return `${parsed.origin}${pathname}`;
};

export const expectedGeminiConversationMatches = (actualUrl?: string, expectedUrl?: string): boolean => {
  if (!actualUrl?.startsWith("https://gemini.google.com/app")) return false;
  const expected = comparableGeminiUrl(expectedUrl);
  return expected === "https://gemini.google.com/app" || comparableGeminiUrl(actualUrl) === expected;
};

export function concreteGeminiConversationUrl(url?: string): string | undefined {
  if (!url?.startsWith("https://gemini.google.com/app/")) return undefined;
  try {
    const parsed = new URL(url);
    return /^\/app\/[^/?#]+\/?$/.test(parsed.pathname) ? `${parsed.origin}${parsed.pathname}` : undefined;
  } catch {
    return undefined;
  }
}

export const safeBrowserUrl = (url: string | undefined, provider: BrowserProvider): string =>
  isStudio(provider) ? studioUrl(url, provider) ?? studioHome(provider) :
  provider === "gemini" ? safeGeminiUrl(url) : safeChatGptUrl(url);

// The editor transitions through /generate without a workspace while creating a conversation.
export function jimengEditorUrl(url?:string) {
  if (!url) return false;
  try {
    const parsed=new URL(url);
    return !parsed.username && !parsed.password && parsed.origin==="https://jimeng.jianying.com" &&
      /^\/ai-tool\/(?:home|generate)\/?$/.test(parsed.pathname);
  } catch { return false; }
}

export const expectedBrowserConversationMatches = (actualUrl: string | undefined, expectedUrl: string | undefined, provider: BrowserProvider): boolean =>
  isStudio(provider) ? Boolean(actualUrl && (studioUrl(expectedUrl, provider)
    ? studioUrl(actualUrl, provider) === studioUrl(expectedUrl, provider)
    : provider==="jimeng" ? jimengEditorUrl(actualUrl) : actualUrl.split(/[?#]/)[0] === studioHome(provider).split("?")[0] || studioUrl(actualUrl, provider)))
    : provider === "gemini" ? expectedGeminiConversationMatches(actualUrl, expectedUrl) : expectedChatGptConversationMatches(actualUrl, expectedUrl);

export const concreteBrowserConversationUrl = (url: string | undefined, provider: BrowserProvider): string | undefined =>
  isStudio(provider) ? studioUrl(url, provider) : provider === "gemini" ? concreteGeminiConversationUrl(url) : concreteChatGptConversationUrl(url);

export function concreteChatGptConversationUrl(url?: string): string | undefined {
  if (!url?.startsWith("https://chatgpt.com/")) return undefined;
  try {
    const parsed = new URL(url);
    return /^\/c\/[^/]+\/?$/.test(parsed.pathname) ? `${parsed.origin}${parsed.pathname}` : undefined;
  } catch {
    return undefined;
  }
}

export function resolveTaskConversationUrl(
  message: { type: string; reason?: string; conversationUrl?: string },
  senderUrl?: string
): string | undefined {
  if (message.type === "TASK_ERROR" && message.reason === "conversation_unavailable") return undefined;
  return concreteChatGptConversationUrl(message.conversationUrl)
    ?? concreteChatGptConversationUrl(senderUrl)
    ?? (senderUrl?.startsWith("https://chatgpt.com/") ? senderUrl : message.conversationUrl);
}

export function resolveBrowserTaskConversationUrl(
  message: { type: string; reason?: string; conversationUrl?: string },
  senderUrl: string | undefined,
  provider: BrowserProvider
): string | undefined {
  if (isStudio(provider)) return studioUrl(message.conversationUrl, provider) ?? studioUrl(senderUrl, provider);
  if (provider === "chatgpt") return resolveTaskConversationUrl(message, senderUrl);
  if (message.type === "TASK_ERROR" && message.reason === "conversation_unavailable") return undefined;
  return concreteGeminiConversationUrl(message.conversationUrl)
    ?? concreteGeminiConversationUrl(senderUrl)
    ?? (senderUrl?.startsWith("https://gemini.google.com/app") ? senderUrl : message.conversationUrl)?.replace(/#pixel-flow-gemini$/, "");
}
