// @ts-check
(() => {
  const GEMINI_ADAPTER_VERSION = 19;
  const scope = globalThis;
  const sleep = ms => globalThis.__pixelFlowDelay?.(ms) ?? new Promise(resolve => setTimeout(resolve, ms));
  const taskKey = input => `${input.projectId}:${input.taskId}`;
  const activeTasks = scope.__pixelFlowGeminiActiveTasks ?? new Set();
  scope.__pixelFlowGeminiActiveTasks = activeTasks;
  const downloading = new Set();

  class GeminiAdapterError extends Error {
    constructor(reason, message) {
      super(message);
      this.reason = reason;
    }
  }

  const conversationUrl = () => location.href.startsWith("https://gemini.google.com/app") ? location.href.replace(/#pixel-flow-gemini$/, "") : "https://gemini.google.com/app";
  const pageMessage = message => chrome.runtime.sendMessage({ ...message, conversationUrl: conversationUrl(), browserProvider: "gemini" });

  async function preparePhase(input, status) {
    const reply = await pageMessage({ type: "TASK_STATUS", projectId: input.projectId, taskId: input.taskId, status });
    if (!reply?.accepted) throw new GeminiAdapterError("submission_stopped", reply?.error || "任务已停止，未发送");
  }

  function editor() {
    return [...document.querySelectorAll('.ql-editor[contenteditable="true"], rich-textarea div[contenteditable="true"][role="textbox"], div[contenteditable="true"][role="textbox"], textarea[aria-label*="Gemini" i]')]
      .find(target => target.isConnected && target.getClientRects().length > 0);
  }

  function sendButton() {
    const direct = document.querySelector('button[aria-label*="Send message" i], button[aria-label*="发送"], button.send-button, button[data-test-id="send-button"]');
    if (direct instanceof HTMLButtonElement && direct.getClientRects().length > 0) return direct;
    return [...document.querySelectorAll("button")].find(button => button.getClientRects().length > 0 &&
      (/^(send( message)?|发送(消息)?)$/i.test(button.getAttribute("aria-label")?.trim() || button.textContent?.trim() || "") ||
       button.querySelector('mat-icon[data-mat-icon-name="send"], mat-icon[fonticon="send"]')));
  }

  function stopButton() {
    return document.querySelector('button[aria-label*="Stop" i], button[aria-label*="停止"], button[data-test-id="stop-button"]');
  }

  function responseBlocks() {
    const selectors = ["model-response", '[data-test-id="model-response"]', ".model-response", "message-content"];
    for (const selector of selectors) {
      const blocks = [...document.querySelectorAll(selector)];
      if (blocks.length) return blocks;
    }
    return [];
  }

  function responseText(block) {
    if (!block) return "";
    const clone = block.cloneNode(true);
    clone.querySelectorAll("button, mat-icon, svg, style, script").forEach(node => node.remove());
    return (clone.innerText || clone.textContent || "").trim();
  }

  function generatedImages(block) {
    if (!block) return [];
    const candidates = [...block.querySelectorAll('img[alt*="generated" i], img[alt*="生成"], .generated-image img, img[src*="googleusercontent.com"]')];
    for (const image of candidates) if (!image.complete && image.loading==="lazy") image.loading="eager";
    return [...new Map(candidates.filter(image => {
      const src = image.currentSrc || image.src || "";
      const marked = /generated|生成|ai/i.test(`${image.alt || ""} ${image.getAttribute("aria-label") || ""}`);
      const large = image.naturalWidth >= 256 && image.naturalHeight >= 256;
      return Boolean(src) && image.complete && large && (marked || src.includes("googleusercontent.com"));
    }).map(image => [image.currentSrc || image.src, image])).values()];
  }

  async function waitForEditor(timeoutMs = 30_000) {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      const current = editor();
      const area = current?.closest(".input-area");
      if (current && (!area || area.classList.contains("children-ready"))) return current;
      await sleep(250);
    }
    const signIn = [...document.querySelectorAll('a[href*="accounts.google.com"], button[aria-label]')].some(node =>
      node.getClientRects().length > 0 && /^(sign in|登录)$/i.test((node.getAttribute("aria-label") || node.textContent || "").trim()));
    throw new GeminiAdapterError(signIn ? "login_required" : "selector_missing", signIn ? "请先登录 Gemini 后重试" : "找不到 Gemini 输入框，请刷新页面后重试");
  }

  const decodeBase64 = base64 => {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    return bytes;
  };

  function composerRoot() {
    return editor()?.closest('fieldset, input-area-v2, .input-area-container, [data-test-id="input-area"]') || document;
  }

  /**
   * @param {Element} input
   * @returns {input is HTMLInputElement}
   */
  function usableUploadInput(input) {
    if (!(input instanceof HTMLInputElement) || !input.isConnected || input.disabled || input.hasAttribute("capture") || input.hasAttribute("webkitdirectory")) return false;
    const accept = (input.accept || input.getAttribute("accept") || "").toLowerCase();
    return !accept || accept.includes("*/*") || /image\/|\.(?:png|jpe?g|webp|gif|avif|heic|heif)\b/i.test(accept);
  }

  function imageUploadInput(root = composerRoot()) {
    const local = [...root.querySelectorAll('input[type="file"]')];
    const global = root === document ? [] : [...document.querySelectorAll('input[type="file"]')];
    const candidates = [...new Set([...local, ...global])].filter(usableUploadInput);
    return candidates.sort((left, right) => {
      const leftAccept = (left.accept || left.getAttribute("accept") || "").toLowerCase();
      const rightAccept = (right.accept || right.getAttribute("accept") || "").toLowerCase();
      return Number(!/image\//i.test(leftAccept)) - Number(!/image\//i.test(rightAccept));
    })[0];
  }

  function attachmentPreviews(root = composerRoot()) {
    return [
      root.querySelectorAll("uploader-file-preview"),
      root.querySelectorAll('file-preview, [data-test-id*="file-preview"], [data-test-id*="attachment-preview"]'),
      root.querySelectorAll('button[aria-label*="Remove file" i], button[aria-label*="Remove attachment" i], button[aria-label*="删除文件"], button[aria-label*="移除文件"]')
    ].sort((a,b) => b.length - a.length)[0];
  }

  function attachmentPreviewCount(root = composerRoot()) {
    return attachmentPreviews(root).length;
  }

  function visibleUploadBusy(root = composerRoot()) {
    return [...root.querySelectorAll('[role="progressbar"], mat-progress-spinner, .upload-progress')]
      .some(node => node.isConnected && node.getClientRects().length > 0 && node.getAttribute("aria-hidden") !== "true");
  }

  async function findUploadInput() {
    const mounted = imageUploadInput();
    if (mounted) return mounted;
    // Gemini mounts its hidden file inputs only after the upload/tools menu opens.
    // Open that menu, never the menu item that launches the native file picker.
    const buttons = /** @type {NodeListOf<HTMLButtonElement>} */ (document.querySelectorAll('button[aria-haspopup="menu"]'));
    const uploadMenu = [...buttons].find(button =>
      button.isConnected && !button.disabled && button.getAttribute("aria-disabled") !== "true"
      && button.getClientRects().length > 0
      && /upload|上传|add files|添加文件/i.test(`${button.getAttribute("aria-label") || ""} ${button.textContent || ""}`)
    );
    const openedMenu = uploadMenu?.getAttribute("aria-expanded") !== "true" ? uploadMenu : undefined;
    openedMenu?.click();
    const started = Date.now();
    while (Date.now() - started < 5_000) {
      const input = imageUploadInput();
      if (input) {
        if (openedMenu?.isConnected && openedMenu.getAttribute("aria-expanded") === "true") openedMenu.click();
        return input;
      }
      await sleep(100);
    }
    if (openedMenu?.isConnected && openedMenu.getAttribute("aria-expanded") === "true") openedMenu.click();
    return undefined;
  }

  function dispatchCodePaste(file) {
    const target = editor();
    if (!target) return false;
    /** @type {HTMLElement} */ (target).focus({ preventScroll: true });
    const transfer = new DataTransfer();
    transfer.items.add(file);
    target.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, composed: true, clipboardData: transfer }));
    return true;
  }

  function dispatchCodeDrop(file) {
    const target = editor();
    if (!target) return false;
    const transfer = new DataTransfer();
    transfer.items.add(file);
    for (const type of ["dragenter", "dragover", "drop"]) {
      target.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, composed: true, dataTransfer: transfer }));
    }
    return true;
  }

  function refreshBackgroundView() {
    if (!document.hidden) return false;
    let refreshed = false;
    const confirm = () => { refreshed = true; };
    window.addEventListener("pixel-flow-view-refreshed", confirm);
    try {
      window.dispatchEvent(new Event("pixel-flow-refresh-view"));
      return refreshed;
    } finally {
      window.removeEventListener("pixel-flow-view-refreshed", confirm);
    }
  }

  async function waitForUploadSignal(expectedPreviewCount, timeoutMs) {
    const started = Date.now();
    let lastWake = started;
    let idleSince = started;
    while (true) {
      if (Date.now() - lastWake >= 1500) {
        refreshBackgroundView();
        lastWake = Date.now();
      }
      const root = composerRoot();
      if (attachmentPreviewCount(root) >= expectedPreviewCount) return true;
      // A brief composer spinner can disappear without ever creating a file.
      // Only fall back after a full quiet interval. Sustained activity goes
      // to the bounded completion wait, never to a second file dispatch.
      const pending = visibleUploadBusy(root) || (expectedPreviewCount === 1 && root.querySelector?.(".with-file-preview"));
      if (pending) {
        if (Date.now() - started >= timeoutMs) return true;
        idleSince = Date.now();
      } else if (Date.now() - idleSince >= timeoutMs) return false;
      await sleep(100);
    }
  }

  async function uploadImages(input, images, url) {
    if (!images?.length) return;
    await preparePhase(input, "uploading");
    const previewsBefore = attachmentPreviewCount();
    if (previewsBefore > 0) throw new GeminiAdapterError("upload_failed", "Gemini 输入区已有附件，已停止发送以避免混入上一次参考图");
    for (const [index, image] of images.entries()) {
      const file = new File([decodeBase64(image.base64)], image.name || `reference-${index + 1}.png`, { type: image.mimeType || "image/png" });
      const expectedPreviewCount = previewsBefore + index + 1;
      const fileInput = await findUploadInput();
      if (url) assertConversation(url);
      const started = Date.now();
      if (fileInput) {
        const transfer = new DataTransfer();
        transfer.items.add(file);
        fileInput.value = "";
        fileInput.files = transfer.files;
        fileInput.dispatchEvent(new Event("input", { bubbles: true }));
        fileInput.dispatchEvent(new Event("change", { bubbles: true }));
      }
      let startedUpload = fileInput && await waitForUploadSignal(expectedPreviewCount, 5_000);
      if (!startedUpload) {
        if (url) assertConversation(url);
        if (!dispatchCodePaste(file)) throw new GeminiAdapterError("selector_missing", `找不到 Gemini 第 ${index + 1} 张图片的代码上传目标`);
        startedUpload = await waitForUploadSignal(expectedPreviewCount, 5_000);
        if (!startedUpload) {
          if (url) assertConversation(url);
          dispatchCodeDrop(file);
          startedUpload = await waitForUploadSignal(expectedPreviewCount, 5_000);
        }
      }
      if (!startedUpload) throw new GeminiAdapterError("upload_failed", `Gemini 第 ${index + 1} 张参考图上传未启动，请刷新 Gemini 页面后重试`);
      // Keep painting without re-uploading.
      let lastWake = started;
      let ready = false, stable = false;
      while (Date.now() - started < 90_000) {
        if (Date.now() - lastWake >= 1500) {
          refreshBackgroundView();
          lastWake = Date.now();
        }
        const root = composerRoot();
        const count = attachmentPreviewCount(root);
        if (count > expectedPreviewCount) throw new GeminiAdapterError("upload_failed", "Gemini 检测到多余附件，已停止上传");
        const busy = visibleUploadBusy(root);
        const complete = !busy && count === expectedPreviewCount;
        if (complete && ready) { stable = true; break; }
        // Give active uploads a bounded grace period. A missing preview
        // with no activity still fails at the original deadline.
        if (!busy && !complete && Date.now() - started >= 60_000) break;
        ready = complete;
        await sleep(500);
      }
      const root = composerRoot();
      const busy = visibleUploadBusy(root);
      const count = attachmentPreviewCount(root);
      if (!stable || busy || count !== expectedPreviewCount) {
        const detail = busy ? "上传进度仍未结束" : `附件预览未稳定（${count}/${expectedPreviewCount}）`;
        throw new GeminiAdapterError("upload_failed", `Gemini 第 ${index + 1} 张参考图上传超时，${detail}，未发送提示词`);
      }
    }
  }

  const normalizePromptText = value => String(value || "").replace(/\u00a0/g, " ").replace(/\r\n?/g, "\n").trim();

  function promptText(target) {
    return target instanceof HTMLTextAreaElement ? target.value : target.innerText || target.textContent || "";
  }

  function promptMatches(target, prompt) {
    return normalizePromptText(promptText(target)) === normalizePromptText(prompt);
  }

  async function setPrompt(target, prompt) {
    target.focus();
    if (target instanceof HTMLTextAreaElement) {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      setter?.call(target, prompt);
    } else {
      const selection = getSelection();
      const range = document.createRange();
      range.selectNodeContents(target);
      selection?.removeAllRanges();
      selection?.addRange(range);
      const inserted = document.execCommand("insertText", false, prompt);
      if (!inserted || !promptMatches(target, prompt)) {
        const paragraph = document.createElement("p");
        paragraph.textContent = prompt;
        target.replaceChildren(paragraph);
      }
    }
    target.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType: "insertText", data: prompt }));
    target.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
    const started = Date.now();
    while (Date.now() - started < 2_000) {
      if (promptMatches(target, prompt)) return;
      await sleep(100);
    }
    throw new GeminiAdapterError("prompt_input_failed", "Gemini 没有写入提示词，请刷新页面后重试");
  }

  const address = () => location.href.split(/[?#]/)[0].replace(/\/$/, "");
  const home = "https://gemini.google.com/app";
  const userTurns = () => [...document.querySelectorAll("user-query, [data-test-id='user-query']")];

  function assertConversation(url) {
    if (address() !== url) throw new GeminiAdapterError("conversation_changed", "Gemini 对话已切换，已停止发送");
  }

  function readyButton(target, prompt, previews) {
    const button = sendButton();
    const current = attachmentPreviews();
    if (target && editor() === target && promptMatches(target, prompt) && button &&
        button.isConnected && !button.disabled && button.getAttribute("aria-disabled") !== "true" &&
        !stopButton()?.getClientRects().length && !visibleUploadBusy() &&
        current.length === previews.length && previews.every((node,i) => node === current[i])) return button;
  }

  async function prepareDraft(prompt, count, url) {
    const until = Date.now() + 20_000;
    let target;
    while (Date.now() < until) {
      assertConversation(url);
      const live = editor();
      if (live && live !== target) {
        target = live;
        if (promptText(target).trim() && !promptMatches(target, prompt)) {
          throw new GeminiAdapterError("prompt_input_failed", "Gemini 输入框已有其他内容，已保留草稿");
        }
        if (!promptMatches(target, prompt)) await setPrompt(target, prompt);
      }
      const previews = [...attachmentPreviews()];
      if (previews.length === count && readyButton(target, prompt, previews)) {
        await sleep(document.hidden ? 600 : 200);
        assertConversation(url);
        if (readyButton(target, prompt, previews)) return { target, prompt, previews, url };
      }
      await sleep(150);
    }
    throw new GeminiAdapterError("selector_missing", "Gemini 提示词、附件或发送按钮未就绪，未发送");
  }

  async function readGeminiImage(image) {
    try {
      const response = await fetch(image.currentSrc || image.src, { signal: AbortSignal.timeout(14000) });
      if (response.ok) {
        const blob = await response.blob();
        if (blob.size && blob.size <= 30 * 1024 * 1024 && /^image\/(png|jpeg|webp)$/.test(blob.type)) {
          const bitmap = await createImageBitmap(blob);
          const valid = bitmap.width >= image.naturalWidth && bitmap.height >= image.naturalHeight;
          bitmap.close();
          if (valid) return blob;
        }
      }
    } catch { /* Fall back to the rendered image. */ }
    const canvas=document.createElement("canvas");
    canvas.width=image.naturalWidth;
    canvas.height=image.naturalHeight;
    const context=canvas.getContext("2d");
    if (!context) throw new GeminiAdapterError("download_failed","无法读取 Gemini 图片");
    context.drawImage(image,0,0);
    return /** @type {Promise<Blob>} */ (new Promise((resolve,reject)=>canvas.toBlob(blob=>blob?resolve(blob):reject(new GeminiAdapterError("download_failed","Gemini 图片解码失败")),"image/png")));
  }

  async function imageToPayload(image) {
    const blob = await readGeminiImage(image);
    const buffer = new Uint8Array(await blob.arrayBuffer());
    let binary = "";
    for (let offset = 0; offset < buffer.length; offset += 0x8000) binary += String.fromCharCode(...buffer.subarray(offset, offset + 0x8000));
    return { base64: btoa(binary), mimeType: blob.type || "image/png" };
  }

  function waitForChange() {
    if (globalThis.__pixelFlowDelay || !document.hidden || !document.body) return sleep(750);
    return new Promise(resolve=>{
      const finish=()=>{clearTimeout(timer); observer.disconnect();resolve(undefined)};
      const observer=new MutationObserver(finish);
      const timer=setTimeout(finish,750);
      observer.observe(document.body,{subtree:true,childList:true,attributes:true,attributeFilter:["src","aria-busy","aria-label"]});
    });
  }
  async function waitForResult(input, previousResponseCount, timeoutMs = 10 * 60_000) {
    const started = Date.now();
    let stableSource = "";
    let stableSince = 0;
    while (Date.now() - started < timeoutMs) {
      const blocks = responseBlocks();
      const latest = blocks.at(-1);
      const images = blocks.length > previousResponseCount ? generatedImages(latest).filter(image =>
        !input.previousImages?.includes(image.currentSrc || image.src)) : [];
      const signature = images.map(image => image.currentSrc || image.src).join("|");
      if (signature!==stableSource) {stableSince=Date.now();stableSource=signature;}
      if (images.length && !stopButton() && Date.now()-stableSince>=1300) {
        downloading.add(taskKey(input));
        const payloads = [];
        for (const image of images) payloads.push(await imageToPayload(image));
        return { images: payloads, responseText: responseText(latest) };
      }
      const text = responseText(latest);
      if (blocks.length > previousResponseCount && !stopButton() && /无法.*(生成|图片)|can't.*generate|cannot.*generate|policy|政策/i.test(text)) {
        throw new GeminiAdapterError("content_policy", "Gemini 未生成图片：可能受到内容政策限制");
      }
      await waitForChange();
    }
    throw new GeminiAdapterError("timeout", "等待 Gemini 生图结果超时");
  }

  async function dispatchDraft(input, draft, previousResponseCount) {
    const { target, prompt, previews, url } = draft;
    const previousUsers = userTurns().length;
    const control = () => readyButton(target, prompt, previews);
    function accepted() {
      const current = address();
      const newChat = url === home && /^https:\/\/gemini\.google\.com\/app\/[\w-]+$/.test(current);
      if (!newChat) assertConversation(url);
      const users = userTurns();
      if (users.length > previousUsers) {
        const last = users.at(-1);
        const query = /** @type {HTMLElement | undefined} */ (last?.querySelector(".query-text") || last);
        const text = normalizePromptText(query?.innerText || query?.textContent).replace(/\s+/g, " ");
        if (text && normalizePromptText(prompt) && !text.includes(normalizePromptText(prompt).replace(/\s+/g, " "))) {
          throw new GeminiAdapterError("conversation_changed", "Gemini 新消息与任务不符，已停止发送");
        }
        if (text) return true;
      }
      return newChat || responseBlocks().length > previousResponseCount;
    }

    assertConversation(url);
    const button = control();
    if (!button || responseBlocks().length !== previousResponseCount) {
      throw new GeminiAdapterError("send_unconfirmed", "Gemini 页面或草稿已变化，未发送");
    }
    // Gemini's rich editor handles Enter separately from the toolbar.
    target.dispatchEvent(new KeyboardEvent("keydown", {
      key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true, composed: true
    }));
    const started = Date.now();
    let retryAllowed = Boolean(prompt.trim());
    let manual = false;
    while (Date.now() - started < 630_000) {
      if (accepted()) {
        // A user turn often appears before the router assigns the conversation ID.
        // This is an observation-only phase. Never return to the retry branch.
        const deadline = Date.now() + 5000;
        while (address() === home && Date.now() < deadline) await waitForChange();
        return;
      }
      const elapsed = Date.now() - started;
      if (retryAllowed) {
        // Once the draft disappears or the control becomes busy, never replay it.
        // A hidden page can keep a submitted draft on screen until it repaints.
        if (document.hidden || control() !== button || userTurns().length !== previousUsers ||
            responseBlocks().length !== previousResponseCount) retryAllowed = false;
        else if (elapsed >= 15_000 && elapsed < 30_000) {
          retryAllowed = false;
          button.click();
        }
      }
      if (!manual && elapsed >= 30_000) {
        manual = true;
        await pageMessage({ type: "TASK_STATUS", projectId: input.projectId, taskId: input.taskId,
          status: "manual_action", detail: "后台未确认发送。可打开真实对话查看，确认未发送前请勿重试。" });
      }
      await waitForChange();
    }
    throw new GeminiAdapterError("manual_action_timeout", "Gemini 仍未确认接收，请检查网页记录");
  }

  async function submitTask(input) {
    const key = taskKey(input);
    if (activeTasks.has(key)) return { accepted: true, duplicate: true };
    activeTasks.add(key);
    try {
      await pageMessage({ type: "TASK_STATUS", projectId: input.projectId, taskId: input.taskId, status: "waiting_page" });
      // The first editor may be replaced while Gemini hydrates the upload controls.
      await waitForEditor();
      const url = input.expectedConversationUrl?.split(/[?#]/)[0].replace(/\/$/, "") || home;
      assertConversation(url);
      const prompt = input.prompt || "";
      const images = input.images || [];
      if (!prompt.trim() && !images.length) throw new GeminiAdapterError("empty_task", "没有可发送的内容");
      await uploadImages(input, images, url);
      assertConversation(url);
      await preparePhase(input, "sending");
      refreshBackgroundView();
      const draft = await prepareDraft(prompt, images.length, url);
      const blocks = responseBlocks();
      const previousResponseCount = blocks.length;
      const previousImages = blocks.flatMap(block => generatedImages(block).map(image => image.currentSrc || image.src));
      input.previousImages = previousImages;
      await dispatchDraft(input, draft, previousResponseCount);
      await pageMessage({ type: "TASK_STATUS", projectId: input.projectId, taskId: input.taskId, status: "generating", detail:"Gemini 已接收提示词，等待生成", previousResponseCount, previousImages });
      const result = await waitForResult(input, previousResponseCount);
      await pageMessage({ type: "TASK_RESULT", projectId: input.projectId, taskId: input.taskId, ...result });
      return { accepted: true };
    } catch (error) {
      await pageMessage({
        type: "TASK_ERROR",
        projectId: input.projectId,
        taskId: input.taskId,
        recovery: true,
        reason: error instanceof GeminiAdapterError ? error.reason : "gemini_error",
        detail: error instanceof Error ? error.message : String(error)
      }).catch(() => {});
      return { accepted: false, error: error instanceof Error ? error.message : String(error) };
    } finally {
      downloading.delete(key);
      activeTasks.delete(key);
    }
  }

  async function resumeTask(input) {
    const key = taskKey(input);
    if (activeTasks.has(key)) return { accepted: true, duplicate: true };
    activeTasks.add(key);
    try {
      const result = await waitForResult(input, input.previousResponseCount ?? 0);
      await pageMessage({ type: "TASK_RESULT", projectId: input.projectId, taskId: input.taskId, ...result, recovery: true });
      return { accepted: true };
    } catch (error) {
      await pageMessage({ type: "TASK_ERROR", projectId: input.projectId, taskId: input.taskId, reason: error instanceof GeminiAdapterError ? error.reason : "gemini_error", detail: error instanceof Error ? error.message : String(error), recovery: true }).catch(() => {});
      return { accepted: false, error: error instanceof Error ? error.message : String(error) };
    } finally {
      downloading.delete(key);
      activeTasks.delete(key);
    }
  }

  const previous = scope.__pixelFlowGeminiMessageListener;
  if (previous) chrome.runtime.onMessage.removeListener(previous);
  const listener = (message, _sender, sendResponse) => {
    if (message?.type === "REFRESH_GEMINI_RENDER") {
      const active = activeTasks.has(taskKey(message));
      const refreshed = active && refreshBackgroundView();
      sendResponse({ refreshed, hidden: document.hidden, adapterVersion: GEMINI_ADAPTER_VERSION,
        reason: refreshed ? undefined : active ? "renderer_inactive" : "task_inactive" });
      return false;
    }
    if (message?.type === "CHECK_GEMINI_ADAPTER") {
      sendResponse({ adapterVersion: GEMINI_ADAPTER_VERSION, submitActive: activeTasks.has(taskKey(message)), downloading:downloading.has(taskKey(message)), url: conversationUrl() });
      return false;
    }
    if (message?.type === "EXECUTE_IN_GEMINI") {
      sendResponse({accepted:true});
      void submitTask(message);
      return false;
    }
    if (message?.type === "RESUME_GEMINI_RESULT") {
      sendResponse({accepted:true});
      void resumeTask(message);
      return false;
    }
    return false;
  };
  scope.__pixelFlowGeminiMessageListener = listener;
  chrome.runtime.onMessage.addListener(listener);
})();
