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
  const { GEMINI_ADAPTER_VERSION } = await import("../src/background/gemini-adapter-bridge.ts");
  assert.ok(content.includes(`GEMINI_ADAPTER_VERSION = ${GEMINI_ADAPTER_VERSION};`));
  assert.match(content, /input\[type="file"\]/);
  assert.match(content, /generatedImages\(latest\)/);
  assert.match(content, /naturalWidth >= 256/);
  assert.match(content, /document\.execCommand\("insertText", false, prompt\)/);
  assert.match(content, /async function prepareDraft\(prompt, count, url\)/);
  assert.match(content, /button\.getAttribute\("aria-disabled"\) !== "true"/);
  assert.doesNotMatch(content, /Gemini 发送按钮不可用/);
  const submit = content.slice(content.indexOf("async function submitTask("), content.indexOf("async function resumeTask("));
  assert.ok(submit.indexOf("await uploadImages(input, images, url)") < submit.indexOf("const draft = await prepareDraft"));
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
  assert.match(content, /root\.querySelectorAll\("uploader-file-preview"\)/);
  assert.match(content, /node\.getClientRects\(\)\.length > 0/);
  assert.match(content, /for \(const \[index, image\] of images\.entries\(\)\)/);
  assert.match(content, /const fileInput = await findUploadInput\(\)/);
  assert.match(content, /fileInput\.dispatchEvent\(new Event\("input"/);
  assert.match(content, /new ClipboardEvent\("paste"/);
  assert.match(content, /new DragEvent\(type/);
  assert.match(content, /complete && ready/);
  const resolver = content.slice(content.indexOf("async function findUploadInput("), content.indexOf("async function uploadImages("));
  assert.match(resolver, /button\[aria-haspopup="menu"\]/);
  assert.doesNotMatch(resolver, /aria-haspopup="dialog"|role="menuitem"/);
  assert.match(content, /await setPrompt\(target, prompt\)/);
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
    preparePhase: async () => {},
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
    preparePhase: async () => {},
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
      if (["busy", "slow", "stalled", "hidden", "transient"].includes(native)) busy = true;
      if (native === "extra") previews += 2;
      if (native === "deferred") composer.pending = true;
    }
  }
  class Transfer {
    files = [];
    items = { add: file => this.files.push(file) };
  }
  class TransferEvent extends Event {
    constructor(type, init) {
      super(type, init);
      this.clipboardData = init.clipboardData;
      this.dataTransfer = init.dataTransfer;
    }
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
    querySelector(selector) { return selector === ".with-file-preview" && this.pending; },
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
  const window = new EventTarget();
  document.hidden = native === "hidden";
  window.addEventListener("pixel-flow-refresh-view", () => {
    if (busy) { busy = false; previews++; events.push("render"); }
  });
  const context = vm.createContext({
    atob, document, window, editor: () => target, HTMLInputElement: FakeInput, DataTransfer: Transfer,
    File: class { constructor(_parts, name) { this.name = name; } },
    Event, ClipboardEvent: TransferEvent, DragEvent: TransferEvent, Date: { now: () => now },
    GeminiAdapterError: class extends Error { constructor(reason, message) { super(message); this.reason = reason; } },
    preparePhase: async () => {},
    sleep: async ms => {
      now += ms;
      if (native === "transient" && now >= 1000) busy = false;
      if (composer.pending && now >= 7000) { composer.pending = false; previews++; }
      if (busy && ((native === "busy" && now >= 2_000) || (native === "slow" && now >= 65_000))) {
        busy = false; previews += 1;
      }
    }
  });
  vm.runInContext(`${section}\nthis.runUpload = uploadImages;`, context);
  return {
    events, elapsed: () => now,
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

test("Gemini keeps hidden attachment previews rendering after upload starts", async () => {
  const h = await uploadHarness({ native: "hidden" });
  await h.run();
  assert.deepEqual(h.events, ["file", "render"]);
});

test("Gemini allows slow active uploads to settle once and times out stalled ones", async () => {
  const slow = await uploadHarness({ native: "slow" });
  await slow.run();
  assert.ok(slow.elapsed() >= 65_500);
  assert.deepEqual(slow.events, ["file"]);
  const stalled = await uploadHarness({ native: "stalled" });
  await assert.rejects(stalled.run, /上传超时.*进度/);
  assert.equal(stalled.elapsed(), 90_000);
  assert.deepEqual(stalled.events, ["file"]);
});

test("Gemini still requires a real preview and rejects duplicates", async () => {
  const deferred = await uploadHarness({ native: "deferred" });
  await deferred.run();
  assert.ok(deferred.elapsed() >= 7500);
  assert.deepEqual(deferred.events, ["file"]);
  const extra = await uploadHarness({ native: "extra" });
  await assert.rejects(extra.run, /多余附件/);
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
  const section = source.slice(source.indexOf("async function readGeminiImage"), source.indexOf("async function dispatchDraft"));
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

async function simulateSend(step, path = "") {
  const source = await readFile(new URL("src/adapters/gemini-content-script.js", root), "utf8");
  const state = { now: 0, clicks: 0, users: [], blocks: [], statuses: [], files: [{}],
    href: "https://gemini.google.com/app" + path, text: "hello" };
  const button = { isConnected: true, getAttribute: () => null, click: () => state.clicks++ };
  const target = { dispatchEvent(event) {
    assert.equal(event.type, "keydown");
    assert.equal(event.key, "Enter");
    state.clicks++;
  } };
  const dispatch = vm.runInNewContext(
    source.slice(source.indexOf("  const address ="), source.indexOf("  async function prepareDraft")) +
    source.slice(source.indexOf("  async function dispatchDraft"), source.indexOf("  async function submitTask")) + "\ndispatchDraft", {
      KeyboardEvent: class { constructor(type, init) { Object.assign(this, init, { type }); } },
      location: state, Date: { now: () => state.now }, GeminiAdapterError: Error,
      document: { get hidden() { return state.hidden; }, querySelectorAll: () => state.users }, responseBlocks: () => state.blocks,
      normalizePromptText: text => text?.trim(), editor: () => target, sendButton: () => button,
      stopButton: () => null, visibleUploadBusy: () => false, attachmentPreviews: () => state.files,
      promptMatches: (_, prompt) => state.text === prompt, pageMessage: async m => state.statuses.push(m.status),
      waitForChange: async () => { state.now += 1000; step(state, button); }
    });
  await dispatch({}, { target, prompt: "hello", previews: [...state.files], url: state.href }, 0);
  return state;
}

const turn = { querySelector: () => null, textContent: "hello" };
test("Gemini accepts matching user turn, new chat or response without replay", async () => {
  for (const change of [s => s.users.push(turn), s => s.href += "/new", s => s.blocks.push({})]) {
    assert.equal((await simulateSend(change)).clicks, 1);
  }
  assert.equal((await simulateSend(s => s.users.push(turn), "/old")).clicks, 1);
  await assert.rejects(simulateSend(s => s.href += "/wrong", "/old"), /conversation_changed/);
  await assert.rejects(simulateSend(s => s.users.push({...turn, textContent:"other"})), /conversation_changed/);
});

test("Gemini retries once at 15s, then resumes on manual submission", async () => {
  const result = await simulateSend(s => {
    if (s.now === 15000) assert.equal(s.clicks, 1);
    if (s.now === 16000) assert.equal(s.clicks, 2);
    if (s.now === 41000) s.users.push(turn);
  });
  assert.equal(result.clicks, 2);
  assert.deepEqual(result.statuses, ["manual_action"]);
});

test("Gemini never retries after even a transient change to the prompt, attachments or button", async () => {
  for (const change of [s => s.text = "", s => s.files = [{}], (_, b) => b.disabled = true]) {
    const result = await simulateSend((s,b) => {
      if (s.now === 2000) change(s,b);
      if (s.now === 3000) { s.text = "hello"; b.disabled = false; }
      if (s.now === 22000) s.blocks.push({});
    });
    assert.equal(result.clicks, 1);
  }
});

test("Gemini bounds manual waiting and never clicks a third time", async () => {
  await assert.rejects(simulateSend(s => assert.ok(s.clicks <= 2)), /manual_action_timeout/);
});

test("Gemini defers fallback paste while the first attachment wrapper is waiting for a preview", async () => {
  const harness = await uploadHarness({ native: "deferred" });
  await harness.run();
  assert.deepEqual(harness.events, ["file"]);
});

test("Gemini allows a late conversation ID after the matching message without a second dispatch", async () => {
  const result = await simulateSend(s => {
    if (s.now === 14000) s.users.push(turn);
    if (s.now === 17000) s.href += "/assigned";
  });
  assert.equal(result.clicks, 1);
  assert.equal(result.now, 17000);
});

test("Gemini waits for composer children and accepts a ready simplified layout", async () => {
  const source = await readFile(new URL("src/adapters/gemini-content-script.js", root), "utf8");
  let ticks = 0;
  const editor = { closest: selector => {
    assert.equal(selector, ".input-area");
    return { classList: { contains: name => name === "children-ready" && ticks > 1 } };
  } };
  const ready = vm.runInNewContext(source.slice(source.indexOf("  async function waitForEditor"), source.indexOf("  const decodeBase64")) + "\nwaitForEditor", {
    editor: () => editor, sleep: async () => { ticks++; }
  });
  assert.equal(await ready(), editor);
  assert.equal(ticks, 2);
});

test("Gemini only reports login_required for a visible sign-in control", async () => {
  const source = await readFile(new URL("src/adapters/gemini-content-script.js", root), "utf8");
  for (const [label,visible,reason] of [["Google 账号", true, "selector_missing"], ["Sign in", false, "selector_missing"], ["登录", true, "login_required"]]) {
    const ready = vm.runInNewContext(source.slice(source.indexOf("  async function waitForEditor"), source.indexOf("  const decodeBase64")) + "\nwaitForEditor", {
      document: { querySelectorAll: () => [{ getClientRects: () => visible ? [{}] : [], getAttribute: () => label }] },
      GeminiAdapterError: Error
    });
    await assert.rejects(ready(0), new RegExp(reason));
  }
});

test("Gemini can prepare before page load completes, but only with a live current adapter", async () => {
  const { waitForGeminiPage, GEMINI_ADAPTER_VERSION } = await import("../src/background/gemini-adapter-bridge.ts");
  const manifest = JSON.parse(await readFile(new URL("public/manifest.json", root), "utf8"));
  assert.equal(manifest.content_scripts.find(entry => entry.js.includes("geminiContentScript.js")).run_at, "document_end");
  let probes = 0;
  const task = { projectId: "p", taskId: "t" };
  const tabs = {
    get: async () => ({ status: "loading", url: "https://gemini.google.com/app" }),
    sendMessage: async (id, message) => {
      assert.equal(id, 51);
      assert.deepEqual(message, { ...task, type: "CHECK_GEMINI_ADAPTER" });
      return {adapterVersion: ++probes === 1 ? GEMINI_ADAPTER_VERSION - 1 : GEMINI_ADAPTER_VERSION};
    }
  };
  await waitForGeminiPage(tabs, 51, task);
  assert.equal(probes, 2);
  await assert.rejects(waitForGeminiPage({get: async () => {throw Error("closed")}}, 51, task), /closed/);
});

test("Gemini does not replay a stale draft after the task window was hidden", async () => {
  const result = await simulateSend(s => {
    s.hidden = s.now < 8000;
    if (s.now === 19000) s.href += "/delayed";
  });
  assert.equal(result.clicks, 1);
  assert.deepEqual(result.statuses, []);
});

test("A standalone view refresh never submits, navigates, opens or selects a tab", async () => {
  const { refreshGeminiView } = await import("../src/background/gemini-adapter-bridge.ts");
  const { resolveBrowserTaskConversationUrl } = await import("../src/background/chatgpt-url.ts");
  const home = "https://gemini.google.com/app";
  assert.equal(resolveBrowserTaskConversationUrl({type:"TASK_STATUS"},home+"#pixel-flow-gemini","gemini"),home);
  const task = {projectId:"p",taskId:"t",browserProvider:"gemini",tabId:17,expectedConversationUrl:home+"/one"};
  const tab = {url:home+"/one",id:17,active:false};
  const sent=[];
  const tabs = {get:async () => tab,sendMessage:async (id,message) => {sent.push([id,message]);return {refreshed:true}}};
  for (const invalid of [undefined,{...task,browserProvider:"chatgpt"},{...task,expectedConversationUrl:home+"/two"}]) {
    assert.equal((await refreshGeminiView(tabs,invalid,()=>true)).refreshed,false);
  }
  tab.active=true;
  assert.equal((await refreshGeminiView(tabs,task,()=>true)).refreshed,false);
  tab.active=false;
  let owner=true;
  assert.equal((await refreshGeminiView({...tabs,get:async()=>{owner=false;return tab}},task,()=>owner)).refreshed,false);
  assert.equal((await refreshGeminiView(tabs,task,()=>true)).refreshed,true);
  assert.deepEqual(sent,[[17,{type:"REFRESH_GEMINI_RENDER",projectId:"p",taskId:"t"}]]);
});

test("A silent refresh reports only an acknowledged render pass and has no send or focus side effects", async () => {
  const src=await readFile(new URL("public/geminiContentScript.js",root),"utf8");
  const window=new EventTarget(), document={hidden:true};
  const fn=vm.runInNewContext(src.slice(src.indexOf("  function refreshBackgroundView"),src.indexOf("  async function waitForUploadSignal"))+"\nrefreshBackgroundView",{window,document,Event});
  assert.equal(fn(),false);
  let ticks=0;
  window.addEventListener("pixel-flow-refresh-view",()=>{ticks++;window.dispatchEvent(new Event("pixel-flow-view-refreshed"))});
  assert.equal(fn(),true);
  document.hidden=false;
  assert.equal(fn(),false);
  assert.equal(ticks,1);
});

test("a brief spinner without any attachment does not suppress the paste fallback", async () => {
  const h = await uploadHarness({ native: "transient" });
  await h.run();
  assert.deepEqual(h.events, ["file", "focus", "paste"]);
  assert.ok(h.elapsed() >= 6000 && h.elapsed() < 10000);
});
