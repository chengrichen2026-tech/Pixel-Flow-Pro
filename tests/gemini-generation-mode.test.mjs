import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import { readBackgroundSource } from "./helpers/background-source.mjs";

const root = new URL("../", import.meta.url);

test("Gemini web mode is packaged and dispatched through its own local adapter", async () => {
  const [background, content, manifestSource, build] = await Promise.all([
    readBackgroundSource(),
    readFile(new URL("public/geminiContentScript.js", root), "utf8"),
    readFile(new URL("public/manifest.json", root), "utf8"),
    readFile(new URL("scripts/build-extension.mjs", root), "utf8")
  ]);
  const manifest = JSON.parse(manifestSource);
  assert.match(background, /mode === "gemini" \? "gemini" : "chatgpt"/);
  assert.match(background, /sendWithCurrentGeminiAdapter/);
  assert.match(background, /type: provider === "gemini" \? "EXECUTE_IN_GEMINI" : "EXECUTE_IN_CHATGPT"/);
  assert.match(background, /type: provider === "gemini" \? "RESUME_GEMINI_RESULT" : "RESUME_CHATGPT_RESULT"/);
  assert.match(content, /GEMINI_ADAPTER_VERSION = 14/);
  assert.match(content, /input\[type="file"\]/);
  assert.match(content, /generatedImages\(latest\)/);
  assert.match(content, /naturalWidth >= 256/);
  assert.match(content, /document\.execCommand\("insertText", false, prompt\)/);
  assert.match(content, /async function waitForSendButton\(target, prompt, timeoutMs = 5_000\)/);
  assert.match(content, /button\.getAttribute\("aria-disabled"\) !== "true"/);
  assert.doesNotMatch(content, /Gemini 发送按钮不可用/);
  const submit = content.slice(content.indexOf("async function submitTask("), content.indexOf("async function resumeTask("));
  assert.ok(submit.indexOf("await uploadImages(input, input.images || [])") < submit.indexOf("const promptEditor = await waitForEditor()"));
  assert.match(content, /target\.isConnected && target\.getClientRects\(\)\.length > 0/);
  assert.match(content, /type: "TASK_RESULT"/);
  assert.ok(manifest.host_permissions.includes("https://gemini.google.com/*"));
  assert.ok(manifest.content_scripts.some(entry => entry.matches.includes("https://gemini.google.com/*") && entry.js.includes("geminiContentScript.js")));
  assert.match(build, /"geminiContentScript\.js"/);
});

test("Gemini reference uploads wait for current-composer previews and preserve the prompt", async () => {
  const content = await readFile(new URL("public/geminiContentScript.js", root), "utf8");
  assert.match(content, /editor\(\)\?\.closest\('fieldset, input-area-v2/);
  assert.match(content, /input\[type="file"\]/);
  assert.match(content, /!accept \|\| accept\.includes\("\*\/\*"\)/);
  assert.match(content, /root\.querySelectorAll\("uploader-file-preview"\)\.length/);
  assert.match(content, /node\.getClientRects\(\)\.length > 0/);
  assert.match(content, /for \(const \[index, image\] of images\.entries\(\)\)/);
  assert.match(content, /const fileInput = await findUploadInput\(\)/);
  assert.match(content, /fileInput\.dispatchEvent\(new Event\("input"/);
  assert.match(content, /new ClipboardEvent\("paste"/);
  assert.match(content, /new DragEvent\(type/);
  assert.match(content, /attachmentPreviewCount\(root\) >= expectedPreviewCount/);
  const resolver = content.slice(content.indexOf("async function findUploadInput("), content.indexOf("async function uploadImages("));
  assert.match(resolver, /button\[aria-haspopup="menu"\]/);
  assert.doesNotMatch(resolver, /aria-haspopup="dialog"|role="menuitem"/);
  assert.match(content, /await setPrompt\(promptEditor, prompt\)/);
  assert.match(content, /promptMatches\(target, prompt\) && button/);
});

test("Gemini code upload accepts generic hidden inputs and re-resolves one input per image", async () => {
  const content = await readFile(new URL("public/geminiContentScript.js", root), "utf8");
  const section = content.slice(content.indexOf("const decodeBase64"), content.indexOf("const normalizePromptText"));
  let previewCount = 0;
  let inputQueries = 0;
  const uploaded = [];
  class FakeInput {
    constructor() {
      this.accept = "";
      this.isConnected = true;
      this.disabled = false;
      this.value = "occupied";
      this.files = [];
    }
    hasAttribute() { return false; }
    getAttribute() { return ""; }
    dispatchEvent(event) {
      if (event.type !== "change") return;
      uploaded.push(this.files.map(file => file.name));
      previewCount += 1;
      activeInput = new FakeInput();
    }
  }
  class FakeDataTransfer {
    constructor() {
      this.files = [];
      this.items = { add: file => this.files.push(file) };
    }
  }
  class FakeFile {
    constructor(_parts, name, options) { this.name = name; this.type = options.type; }
  }
  class FakeEvent {
    constructor(type) { this.type = type; }
  }
  let activeInput = new FakeInput();
  const composer = {
    querySelectorAll(selector) {
      if (selector === 'input[type="file"]') { inputQueries += 1; return [activeInput]; }
      if (selector === "uploader-file-preview") return Array.from({ length: previewCount }, () => ({}));
      return [];
    }
  };
  const document = { querySelectorAll: () => [] };
  const context = vm.createContext({
    atob,
    document,
    editor: () => ({ closest: () => composer }),
    HTMLInputElement: FakeInput,
    DataTransfer: FakeDataTransfer,
    File: FakeFile,
    Event: FakeEvent,
    GeminiAdapterError: class extends Error {},
    pageMessage: async () => {},
    sleep: async () => {}
  });
  vm.runInContext(`${section}\nthis.runUpload = uploadImages;`, context);
  await context.runUpload({ projectId: "p", taskId: "t" }, [
    { base64: "YQ==", name: "one.png", mimeType: "image/png" },
    { base64: "Yg==", name: "two.png", mimeType: "image/png" }
  ]);
  assert.deepEqual(uploaded, [["one.png"], ["two.png"]]);
  assert.ok(inputQueries >= 2, "each image resolves the current live file input");
});

test("Gemini code upload pastes files when the page has no mounted file input", async () => {
  const content = await readFile(new URL("public/geminiContentScript.js", root), "utf8");
  const section = content.slice(content.indexOf("const decodeBase64"), content.indexOf("const normalizePromptText"));
  let previewCount = 0;
  const events = [];
  class FakeInput {}
  class FakeDataTransfer {
    constructor() {
      this.files = [];
      this.items = { add: file => this.files.push(file) };
    }
  }
  class FakeFile {
    constructor(_parts, name, options) { this.name = name; this.type = options.type; }
  }
  class FakeEvent {
    constructor(type, init = {}) { this.type = type; Object.assign(this, init); }
  }
  const composer = {
    querySelectorAll(selector) {
      if (selector === "uploader-file-preview") return Array.from({ length: previewCount }, () => ({}));
      return [];
    }
  };
  const target = {
    closest: () => composer,
    focus() {},
    dispatchEvent(event) {
      events.push(event.type);
      if (event.type === "paste") previewCount += event.clipboardData.files.length;
    }
  };
  const document = { querySelectorAll: () => [] };
  let now = 0;
  const context = vm.createContext({
    atob,
    document,
    editor: () => target,
    HTMLInputElement: FakeInput,
    DataTransfer: FakeDataTransfer,
    File: FakeFile,
    Event: FakeEvent,
    ClipboardEvent: FakeEvent,
    DragEvent: FakeEvent,
    GeminiAdapterError: class extends Error {},
    pageMessage: async () => {},
    Date: { now: () => now },
    sleep: async ms => { now += ms; }
  });
  vm.runInContext(`${section}\nthis.runUpload = uploadImages;`, context);
  await context.runUpload({ projectId: "p", taskId: "t" }, [
    { base64: "YQ==", name: "pasted.png", mimeType: "image/png" }
  ]);
  assert.deepEqual(events, ["paste"]);
  assert.equal(previewCount, 1);
});

async function uploadHarness({ lazy = false, native = "ready", paste = true, drop = true } = {}) {
  const source = await readFile(new URL("public/geminiContentScript.js", root), "utf8");
  const section = source.slice(source.indexOf("const decodeBase64"), source.indexOf("const normalizePromptText"));
  let now = 0, previews = 0, expanded = false, mounted = !lazy, busy = false;
  const events = [];
  class FakeInput {
    isConnected = true;
    disabled = false;
    accept = "image/*";
    files = [];
    hasAttribute() { return false; }
    getAttribute(name) { return name === "accept" ? this.accept : null; }
    dispatchEvent(event) {
      if (event.type !== "change") return;
      events.push("file");
      if (native === "ready") previews += this.files.length;
      if (native === "busy") busy = true;
    }
  }
  class Transfer {
    files = [];
    items = { add: file => this.files.push(file) };
  }
  class Event {
    constructor(type, init = {}) { this.type = type; Object.assign(this, init); }
  }
  const input = new FakeInput();
  const documentOnlyInput = new FakeInput();
  documentOnlyInput.accept = ".txt,.pdf";
  documentOnlyInput.dispatchEvent = () => { throw new Error("must not upload an image to the document-only input"); };
  const menu = {
    isConnected: true, disabled: false, textContent: "",
    getClientRects: () => [{}],
    getAttribute: name => name === "aria-label" ? "上传和工具" : name === "aria-expanded" ? String(expanded) : "false",
    click() { expanded = !expanded; mounted = true; events.push(expanded ? "menu-open" : "menu-close"); }
  };
  const spinner = { isConnected: true, getClientRects: () => [{}], getAttribute: () => "false" };
  const composer = {
    querySelectorAll(selector) {
      if (selector === "uploader-file-preview") return Array.from({ length: previews }, () => ({}));
      if (selector.includes("progressbar")) return busy ? [spinner] : [];
      return [];
    }
  };
  const target = {
    closest: () => composer,
    focus() { events.push("focus"); },
    dispatchEvent(event) {
      events.push(event.type);
      if (event.type === "paste" && paste) previews += event.clipboardData.files.length;
      if (event.type === "drop" && drop) previews += event.dataTransfer.files.length;
    }
  };
  const document = {
    querySelectorAll(selector) {
      if (selector === 'input[type="file"]') return mounted ? [documentOnlyInput, input] : [];
      if (selector === 'button[aria-haspopup="menu"]') return [menu];
      return [];
    }
  };
  const context = vm.createContext({
    atob, document, editor: () => target, HTMLInputElement: FakeInput, DataTransfer: Transfer,
    File: class { constructor(_parts, name) { this.name = name; } },
    Event, ClipboardEvent: Event, DragEvent: Event, Date: { now: () => now },
    GeminiAdapterError: class extends Error { constructor(reason, message) { super(message); this.reason = reason; } },
    pageMessage: async () => {},
    sleep: async ms => {
      now += ms;
      if (busy && now >= 2_000) { busy = false; previews += 1; }
    }
  });
  vm.runInContext(`${section}\nthis.runUpload = uploadImages;`, context);
  return {
    events,
    run: () => context.runUpload({ projectId: "p", taskId: "t" }, [{ base64: "YQ==", name: "product.png", mimeType: "image/png" }])
  };
}

test("Gemini mounts lazy upload inputs through the tools menu without opening a file chooser", async () => {
  const harness = await uploadHarness({ lazy: true });
  await harness.run();
  assert.deepEqual(harness.events, ["menu-open", "menu-close", "file"]);
});

test("Gemini retries an ignored file-input upload through focused paste", async () => {
  const harness = await uploadHarness({ native: "ignored" });
  await harness.run();
  assert.deepEqual(harness.events, ["file", "focus", "paste"]);
});

test("Gemini waits for an upload already in progress without sending duplicate references", async () => {
  const harness = await uploadHarness({ native: "busy" });
  await harness.run();
  assert.deepEqual(harness.events, ["file"]);
});

test("Gemini reports an upload that never started after exhausting code upload methods", async () => {
  const harness = await uploadHarness({ native: "ignored", paste: false, drop: false });
  await assert.rejects(harness.run, error => error.reason === "upload_failed" && error.message.includes("上传未启动"));
  assert.deepEqual(harness.events, ["file", "focus", "paste", "dragenter", "dragover", "drop"]);
});

test("Gemini uses the same guarded local-web concurrency and persistent run mode", async () => {
  const background = await readBackgroundSource();
  assert.match(background, /const isLocalWebMode = \(mode\) => mode === "browser" \|\| mode === "gemini"/);
  assert.match(background, /normalizedGenerationMode = \(mode\)[\s\S]*mode === "gemini" \? "gemini" : "browser"/);
  assert.match(background, /if \(isLocalWebMode\(mode\) && browserRunning >= MAX_BROWSER_CONCURRENCY\)/);
  assert.match(background, /concreteBrowserConversationUrl\(runtime\.conversationUrl, provider\)/);
});

test("Gemini writes back new displayed images in order without requesting original downloads", async () => {
  const source = await readFile(new URL("src/adapters/gemini-content-script.js", root), "utf8");
  const section = source.slice(source.indexOf("async function readGeminiImage"), source.indexOf("async function waitForAcknowledgement"));
  const shown = "https://lh3.googleusercontent.com/gg/example=s512-rj";
  const image = { currentSrc: shown, naturalWidth: 512, naturalHeight: 512 };
  const second = { ...image, currentSrc: "blob:https://gemini.google.com/second" };
  const old = { ...image, currentSrc: "blob:https://gemini.google.com/old" };
  const fetched = [];
  let now = 0;
  const run = vm.runInNewContext(section + "\nwaitForResult", {
    Date: { now: () => now },
    sleep: async ms => { now += ms; },
    document: {
      hidden: false,
      createElement: () => ({
        getContext: () => ({ drawImage: drawn => assert.equal(drawn, second) }),
        toBlob: callback => callback(new Blob(["fallback"], { type: "image/png" }))
      })
    },
    downloading: new Set(),
    taskKey: input => input.taskId,
    responseBlocks: () => [[], [old, image, second]],
    generatedImages: block => block,
    responseText: () => "generated",
    stopButton: () => false,
    AbortSignal,
    createImageBitmap: async () => ({ width: 512, height: 512, close() {} }),
    fetch: async url => {
      fetched.push(url);
      return { ok: url === shown, blob: async () => new Blob(["displayed"], { type: "image/webp" }) };
    },
    btoa
  });
  const result = await run({ taskId: "t", previousImages: [old.currentSrc] }, 1);
  assert.deepEqual(fetched, [shown, second.currentSrc]);
  assert.deepEqual(JSON.parse(JSON.stringify(result)), {
    images: [
      { base64: btoa("displayed"), mimeType: "image/webp" },
      { base64: btoa("fallback"), mimeType: "image/png" }
    ],
    responseText: "generated"
  });
});

test("Old Gemini download prompts are hidden while other task details still render", async () => {
  const { taskCardDetail } = await import("../src/domain/generation-ui.ts");
  const { runEventPatch } = await import("../src/domain/run-projection.ts");
  assert.equal(taskCardDetail({ statusDetail: "已回传预览，点击「取原图」重试完整尺寸下载" }), undefined);
  assert.equal(taskCardDetail({ statusDetail: "正在写回" }), "正在写回");
  assert.equal(runEventPatch({ type: "TASK_RESULT", images: [{}] }).detail, null);
  assert.equal(runEventPatch({ type: "TASK_RESULT", images: [] }).detail, "已完成，但没有生成内容");
});
