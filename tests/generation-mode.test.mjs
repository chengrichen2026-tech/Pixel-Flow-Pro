import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import { readBackgroundSource } from "./helpers/background-source.mjs";

const root = new URL("../", import.meta.url);

test("browser runs wait for an in-flight mode save", async () => {
  const source = await readFile(new URL("src/App.tsx", root), "utf8");
  assert.match(source, /const pendingSettingsSave=useRef<Promise<void>>\(Promise\.resolve\(\)\)/);
  assert.match(source, /const trackSave=async\(saving:Promise<void>\)/);
  assert.match(source, /await pendingSettingsSave\.current/);
  assert.match(source, /let currentTask=useStore\.getState\(\)\.project\?\.graph\.nodes\.find/);
  assert.match(source, /aria-label="生图模式"/);
  assert.match(source, /aria-label="Web-img 执行方式"/);
  assert.match(source, /generationModeForProvider\('gpt_web',next,chosen\)/);
});

test("running ChatGPT task groups stay expanded so background tabs are not frozen", async () => {
  const source = await readBackgroundSource();
  assert.match(source, /title: TASK_TAB_GROUP_TITLE,[\s\S]*?collapsed: false/);
  assert.doesNotMatch(source, /title: TASK_TAB_GROUP_TITLE,[\s\S]*?collapsed: true/);
  assert.match(source, /if \(message\.type === "TASK_RESULT"\) \{\s*await tabRegistry\.hibernate\(key\)/);
});

test("a new run clears stale status detail before queueing", async () => {
  const source = await readBackgroundSource();
  assert.match(source, /status: "queued",\s*detail: void 0/);
});

test("new runs wait for startup recovery before entering the scheduler", async () => {
  const source = await readBackgroundSource();
  assert.match(source, /var startupRecoveryReady = Promise\.resolve\(\)/);
  assert.match(source, /void startupRecoveryReady\.then\(\(\) => updateScheduler\(async \(\) => \{/);
  assert.ok(source.includes("startupRecoveryReady = reconcileSchedulerSnapshot()"));
  assert.ok(source.includes("recoverInterruptedApiTasks()"));
});


test("manual-action errors prefer the concrete conversation URL reported by the page", async () => {
  const source = await readBackgroundSource();
  assert.match(source, /function resolveTaskConversationUrl/);
  assert.match(source, /concreteChatGptConversationUrl\(message\.conversationUrl\)/);
  assert.match(source, /\?\? concreteChatGptConversationUrl\(senderUrl\)/);
});

test("opening a task recovers from a stale tab mapping", async () => {
  const source = await readBackgroundSource();
  assert.match(source, /expectedUrl === baseUrl && liveConversationUrl/);
  assert.match(source, /if \(!\(error instanceof ConversationUnavailableError\)\) throw error/);
  assert.match(source, /conversationUrl: conversationUrl \?\? previous\?\.conversationUrl \?\? safeBrowserUrl\(undefined, provider\)/);
});

test("waiting for a ChatGPT task tab fails closed on removal or timeout", async () => {
  const background = await readBackgroundSource();
  assert.match(background, /async function waitForTabReady\(tabId, timeoutMs = 30_000\)/);
  assert.match(background, /chrome\.tabs\.onRemoved\.addListener\(removed\)/);
  assert.match(background, /ChatGPT任务标签页在准备完成前被关闭/);
  assert.match(background, /等待ChatGPT任务标签页就绪超过30秒/);
});

test("ChatGPT temporary generation errors retry automatically with a hard limit", async () => {
  const source = await readFile(new URL("public/contentScript.js", root), "utf8");
  assert.match(source, /function findTemporaryRetryButton\(\)/);
  assert.match(source, /const retryButton = !isGenerating \? findTemporaryRetryButton\(\) : void 0/);
  assert.match(source, /if \(automaticRetryCount >= 2\)/);
  assert.match(source, /retryButton\.click\(\)/);
});

test("ChatGPT content-policy refusals terminate instead of staying in recovery", async () => {
  const source = await readFile(new URL("public/contentScript.js", root), "utf8");
  assert.match(source, /function isContentPolicyRefusal\(turn\)/);
  assert.match(source, /图片\.\{0,24\}.*内容政策/);
  assert.match(source, /content policy\|policies/);
  assert.match(source, /hasNewTurn && !isGenerating && isContentPolicyRefusal\(latest\)/);
  assert.match(source, /new AdapterError\("content_policy", "ChatGPT 因内容政策拒绝生成图片"\)/);
});

test("ChatGPT recognizes current heading-labeled user and assistant turns", async () => {
  const content = await readFile(new URL("public/contentScript.js", root), "utf8");
  const section = content.slice(content.indexOf("var assistantSelector"), content.indexOf("var AdapterError"));
  const userTurn = { parentElement: null };
  const assistantBlock = { parentElement: null, contains: () => false };
  const userBlock = { contains: turn => turn === userTurn };
  const headings = [
    { innerText: "你说：", textContent: "你说：", parentElement: userBlock },
    { innerText: "ChatGPT 说：", textContent: "ChatGPT 说：", parentElement: assistantBlock }
  ];
  const document = {
    querySelectorAll: selector => selector === "h4" ? headings : selector.includes(':user') ? [userTurn] : []
  };
  const context = vm.createContext({ document });
  vm.runInContext(`${section}\nthis.readUsers = userTurns; this.readAssistants = assistantTurns;`, context);
  assert.equal(context.readUsers().length, 1);
  assert.equal(context.readAssistants().length, 1);
  assert.equal(context.readAssistants()[0], assistantBlock);
});

test("manual send keeps the task alive until the user submits and the result returns", async () => {
  const content = await readFile(new URL("public/contentScript.js", root), "utf8");
  const background = await readBackgroundSource();
  const app = await readFile(new URL("src/App.tsx", root), "utf8");
  assert.match(content, /await input\.onManualAction\?\.\(\)/);
  assert.match(content, /10 \* 6e4/);
  assert.match(background, /else if \(message\.type === "TASK_ERROR"\)/);
  assert.match(app, /taskRunStatus\(n\),active=isActiveTaskRun\(n\),statusText=taskStatusLabel\(n\)/);
  assert.match(app, /role="status">\{configurationError\|\|n\.statusDetail\}/);
});

test("ChatGPT send confirmation never falls back to native form submission", async () => {
  const source = await readFile(new URL("public/contentScript.js", root), "utf8");
  assert.doesNotMatch(source, /requestSubmit\(/);
  assert.match(source, /const retrySendButton = findSendButton\(\)/);
  assert.match(source, /if \(retrySendButton && !retrySendButton\.disabled\) retrySendButton\.click\(\)/);
  assert.match(source, /15e3,[\s\S]*?synthetic click was not accepted/);
  assert.match(source, /15e3,[\s\S]*?second ChatGPT send click was not accepted/);
});

test("a new ChatGPT conversation URL gets a hydration grace period before rejection", async () => {
  const source = await readFile(new URL("public/contentScript.js", root), "utf8");
  assert.match(source, /let pendingConversationStartedAt = 0/);
  assert.match(source, /Date\.now\(\) - pendingConversationStartedAt <= 15e3/);
  assert.match(source, /if \(!submittedTurnIsStillVisible\(previousUserTurnCount, prompt\)\)/);
});

test("conversation continuity ignores Markdown markers removed by ChatGPT rendering", async () => {
  const source = await readFile(new URL("public/contentScript.js", root), "utf8");
  assert.match(source, /function normalizeComparableTurnText\(text\)/);
  assert.match(source, /function normalizeSemanticTurnText\(text\)/);
  assert.match(source, /replace\(\/\[\^\\p\{L\}\\p\{N\}\]\+\/gu, ""\)/);
  assert.match(source, /const submittedText = normalizeSemanticTurnText\(prompt\)/);
  assert.match(source, /const latestText = normalizeSemanticTurnText\(turns\.at\(-1\)/);
  assert.match(source, /```\[a-z0-9_-\]\*\|```/);
  assert.match(source, /`\(\[\^`\]\*\)`/);
  assert.match(source, /submittedText\.slice\(0, 80\)/);
  assert.match(source, /submittedText\.slice\(-80\)/);
  assert.match(source, /lockedConversationUrl = `\$\{current\.origin\}\$\{current\.pathname\}`/);
});

test("long image prompts resume across ChatGPT full-page navigation", async () => {
  const content = await readFile(new URL("public/contentScript.js", root), "utf8");
  const background = await readBackgroundSource();
  assert.match(content, /"RESUME_CHATGPT_RESULT"/);
  assert.match(content, /async function resumeTask\(input\)/);
  assert.match(content, /ChatGPT 对话已打开，但没有找到已发送的任务消息/);
  assert.match(background, /var browserTaskMessages/);
  assert.match(background, /"browserTaskMessages"/);
  assert.match(background, /async function saveBrowserTaskMessages\(\)/);
  assert.match(background, /function recoveryMessage\(message\)/);
  assert.match(background, /return \{ \.\.\.message, images: \[\] \}/);
  assert.match(background, /browserTaskMessages\.set\(key, recoveryMessage\(message\)\)/);
  assert.match(background, /await saveBrowserTaskMessages\(\)/);
  assert.match(background, /await schedulerReady/);
  assert.match(background, /chrome\.tabs\.onUpdated\.addListener/);
  assert.match(background, /const observedUrl = changeInfo\.url \?\? tab\.url/);
  assert.match(background, /changeInfo\.status !== "complete" && !changeInfo\.url/);
  assert.match(background, /observedUrl\.includes\("\?prompt="\)/);
  assert.match(background, /world: "MAIN"/);
  assert.match(background, /type: "RESUME_CHATGPT_RESULT"/);
  assert.match(background, /const resumedMessage = \{ \.\.\.message, expectedConversationUrl: observedUrl \}/);
  assert.match(background, /tabRegistry\.updateConversation\(key, observedUrl\)/);
  assert.match(background, /browserTaskMessages\.set\(key, resumedMessage\)/);
  assert.match(background, /conversationUrl: observedUrl/);
});

test("API mode submits persistent jobs and reconnects with apiJobId", async () => {
  const source = await readBackgroundSource();
  const manifest = await readFile(new URL("public/manifest.json", root), "utf8");
  assert.match(source, /API_WORKER_URL = "http:\/\/127\.0\.0\.1:43129"/);
  assert.match(source, /apiJobId: jobId/);
  assert.match(source, /const runtime = resolveTaskRuntime\(task, latestRun\)/);
  assert.match(source, /const runtimeTask = \{ \.\.\.task, apiJobId: runtime\.providerJobId/);
  assert.match(source, /let jobId = task\.apiJobId;\s*if \(!jobId\) \{\s*await persistAndBroadcast\(\{ type: "TASK_STATUS", projectId, taskId, status: "sending"/);
  assert.match(manifest, /http:\/\/127\.0\.0\.1:43129\/\*/);
});

test("generation messages persist TaskRun and project projection in one transaction", async () => {
  const background = await readBackgroundSource();
  assert.match(background, /var taskRunRepository = new TaskRunRepository\(database\.runs\)/);
  assert.match(background, /await startTaskRun\(message\.projectId, taskId\)/);
  assert.match(background, /mutateGenerationState\(message\.projectId/);
  assert.match(background, /this\.database\.projects, this\.database\.assets, this\.database\.runs/);
  assert.match(background, /runEventStatus\(message\)/);
  assert.match(background, /taskRunRepository\.advance\(run\.id, status/);
  assert.match(background, /projectRunToLegacyTask\(run\)/);
  assert.match(background, /isDuplicateTerminalRunEvent\(run\.status, status\)/);
  assert.doesNotMatch(background, /mirrorTaskMessageToRun/);
  assert.match(background, /runStatus: "canceled", detail: "任务已取消"/);
  assert.match(background, /await startTaskRun\(projectId, taskId\);\s*await persistAndBroadcast\(\{ type: "TASK_STATUS", projectId, taskId, status: "generating", runStatus: "delivering"/);
});

test("cancelled or deleted Team Web jobs cannot be restored after extension restart", async () => {
  const background = await readBackgroundSource();
  assert.match(background, /if \(\[404, 409, 410\]\.includes\(status\)\) \{\s*await clearActiveTeamWebJob\(true, expected\)/);
  assert.match(background, /const activeTeamWebJob = message\.projectId === TEAM_WEB_PROJECT_ID \? activeTeamWebJobs\.get\(cancelId\) : void 0/);
  assert.match(background, /if \(activeTeamWebJob\) await clearActiveTeamWebJob\(false, activeTeamWebJob\)/);
});

test("normal, batch and retry actions share one run interface", async () => {
  const background = await readBackgroundSource();
  const store = await readFile(new URL("src/store.ts", root), "utf8");
  assert.match(store, /const requestTaskRuns = async \(projectId:string,taskIds:string\[\]\)/);
  assert.match(store, /type:"RUN_TASKS",projectId,taskIds/);
  assert.match(store, /await requestTaskRuns\(p\.id,\[taskId\]\)/);
  assert.match(store, /await requestTaskRuns\(p\.id,children\.map\(child=>child\.task\.id\)\)/);
  assert.doesNotMatch(store, /get\(\)\.updateNode\(taskId,\{status:"queued"/);
  assert.doesNotMatch(store, /node\.kind==="task"&&failedIds\.has\(node\.id\)\?\{\.\.\.node,status:"queued"/);
  assert.doesNotMatch(store, /HIBERNATE_TASK_TABS/);
  assert.match(background, /const providerJobId = run\?\.providerJobId \|\| task\?\.apiJobId/);
  assert.match(background, /run\?\.conversationUrl \?\? \(task\?\.kind === "task" \? task\.conversationUrl/);
  assert.match(background, /run \? run\.status === "completed" : task\.status === "completed"/);
});

test("normal API generation does not show a status detail as an alert", async () => {
  const source = await readBackgroundSource();
  const app = await readFile(new URL("src/App.tsx", root), "utf8");
  const store = await readFile(new URL("src/store.ts", root), "utf8");
  assert.match(source, /status: "sending", detail: void 0/);
  assert.match(source, /status: "generating", detail: void 0, apiJobId: jobId/);
  assert.doesNotMatch(source, /正在重连本机 API 任务|正在向本机 API 任务服务提交请求/);
  assert.doesNotMatch(source, /API 任务已由本机服务持久执行，扩展重载后可恢复/);
  assert.match(app, /taskDetailTone\(n,configurationError\)/);
  assert.match(store, /status:"queued",runtimeStatus:"queued" as const,statusDetail:undefined/);
});

test("switching to browser mode clears inherited API job state", async () => {
  const modeUi = await readFile(new URL("src/App.tsx", root), "utf8");
  const background = await readBackgroundSource();
  assert.match(modeUi, /apiJobId:undefined,statusDetail:undefined/);
  assert.match(modeUi, /conversationUrl:undefined,recoverableResult:false/);
  assert.match(modeUi, /modeLocked\(n\.status\)/);
  assert.match(background, /providerJobId: event\.clearApiJobId \? null : event\.apiJobId/);
});

test("browser results collect only the latest assistant carousel", async () => {
  const source = await readFile(new URL("public/contentScript.js", root), "utf8");
  const section = source.slice(source.indexOf("function generatedImageSource("), source.indexOf("function decodeImage("));
  const image = (id) => ({ src: `blob:${id}`, complete: false, naturalWidth: 0 });
  const images = Array.from({ length: 5 }, (_, index) => image(index + 1));
  const slides = images.map((asset) => ({ querySelector: () => asset }));
  const group = { querySelectorAll: () => slides };
  let turnState = "complete";
  const currentExchange = {
    contains: () => true,
    querySelector: () => ({ getAttribute: () => turnState }),
    querySelectorAll: (selector) => selector.includes("generated-image-preview") ? [images[0]] : [group],
  };
  const oldImage = image("old");
  const oldExchange = {
    querySelector: () => ({ getAttribute: () => "complete" }),
    querySelectorAll: () => [{ querySelectorAll: () => [{ querySelector: () => oldImage }] }],
  };
  const latest = {
    closest: () => currentExchange,
    querySelectorAll: () => [],
    cloneNode: () => ({ textContent: "ChatGPT 说：已生成 5 张", querySelectorAll: () => [] }),
  };
  const context = vm.createContext({
    assistantTurns: () => [latest],
    userTurns: () => [{ closest: () => oldExchange }],
    normalizeTurnText: (value) => value.trim(),
  });
  vm.runInContext(`${section}\nthis.extract = extractLatestResult; this.expects = expectsGeneratedImages; this.imageClaimed = responseIndicatesGeneratedImage;`, context);
  assert.equal(context.expects("参考图保持品牌表达，高裂变生成5张"), true);
  assert.equal(context.imageClaimed("ChatGPT\n已生成 5 张竖向广告图"), true);
  assert.equal(context.imageClaimed("已生成一份报告"), false);
  assert.deepEqual([...context.extract().images], images.map((asset) => asset.src));
  assert.equal(context.extract().responseText, "已生成 5 张");
  assert.equal(context.extract().galleryReady, true);
  context.assistantTurns = () => [{ ...latest, cloneNode: () => ({ textContent: "ChatGPT", querySelectorAll: () => [] }) }];
  assert.equal(context.extract().responseText, "", "standalone role headings are not task results");
  context.assistantTurns = () => [latest];
  turnState = "streaming";
  assert.equal(context.extract().galleryReady, false);
  turnState = "complete";
  slides[4] = { querySelector: () => null };
  assert.equal(context.extract().galleryReady, false);
  context.assistantTurns = () => [];
  assert.equal(context.extract().hasCurrentGallery, false);
  context.assistantTurns = () => [{ ...latest, closest: () => null, querySelector: () => null, querySelectorAll: selector => selector.includes('role="group"') || selector.includes("generated-image-preview") ? [] : [image("legacy")] }];
  assert.deepEqual([...context.extract().images], ["blob:legacy"]);
});

test("ChatGPT image progress percentages are not completed as text results", async () => {
  const source = await readFile(new URL("public/contentScript.js", root), "utf8");
  const section = source.slice(source.indexOf("function normalizeTurnText("), source.indexOf("function extractLatestResult("));
  const context = vm.createContext({});
  vm.runInContext(`${section}\nthis.isTransient = isTransientResponseText;`, context);
  assert.equal(context.isTransient("布置场景94%"), true);
  assert.equal(context.isTransient("最后再微调一下… 95%"), true);
  assert.equal(context.isTransient("图片已经生成完成"), false);
});

test("reinjected ChatGPT adapter replaces a stale page listener after extension reload", async () => {
  const content = await readFile(new URL("public/contentScript.js", root), "utf8");
  const background = await readBackgroundSource();
  assert.match(content, /CHATGPT_ADAPTER_VERSION = 40/);
  assert.match(background, /CHATGPT_ADAPTER_VERSION = 40/);
  assert.match(content, /__gptNodeCanvasMessageListener/);
  assert.match(content, /removeListener\(previousMessageListener\)/);
  assert.match(content, /addListener\(currentMessageListener\)/);
  assert.doesNotMatch(content, /if \(contentScriptScope\.__gptNodeCanvasAdapterVersion !== CHATGPT_ADAPTER_VERSION\)/);
});

test("browser results are recovered by a service-worker alarm without opening the conversation", async () => {
  const content = await readFile(new URL("public/contentScript.js", root), "utf8");
  const background = await readBackgroundSource();
  assert.match(background, /BROWSER_RESULT_RECOVERY_ALARM = "pixel-flow-browser-result-recovery"/);
  assert.match(background, /scheduleBrowserResultRecoveryAlarm\(\)/);
  assert.match(background, /if \(browserTaskMessages\.size > 0\) scheduleBrowserResultRecoveryAlarm\(\)/);
  assert.match(background, /async function reconcileBrowserTaskResults\(\)/);
  assert.match(background, /type: "RESUME_CHATGPT_RESULT"/);
  assert.match(background, /alarm\.name === BROWSER_RESULT_RECOVERY_ALARM/);
  assert.match(background, /if \(message\.phase !== "submitted" \|\| adapterState\?\.submitActive/);
  assert.match(background, /const concreteUrl = concreteBrowserConversationUrl\(mapped\.conversationUrl, provider\)/);
  assert.match(background, /Date\.now\(\) - \(message\.submittedAt \?\? message\.startedAt \?\? 0\) > 12e4/);
  assert.match(background, /await chrome\.tabs\.reload\(mapped\.tabId\)/);
  assert.match(content, /__gptNodeCanvasActiveResumeTasks/);
  assert.match(content, /__gptNodeCanvasActiveSubmitTasks/);
  assert.match(content, /activeSubmitTasks\.has\(resumeKey\)/);
  assert.match(content, /taskPhases\.set\(taskKey, "preparing_tab"\)/);
  assert.match(content, /await input\.onPhase\?\.\("submitted"\)/);
  assert.match(content, /signalBackgroundPageActivity\(\)/);
  assert.match(content, /activeResumeTasks\.has\(resumeKey\)/);
  assert.match(content, /type: "TASK_ERROR",\s*recovery: true/);
  assert.match(background, /message\.type === "TASK_ERROR" && recoveryMessageState\?\.phase === "submitted" && !message\.recovery/);
});

test("ChatGPT image responses wait for hydrated image DOM before completing", async () => {
  const source = await readFile(new URL("public/contentScript.js", root), "utf8");
  const background = await readBackgroundSource();
  assert.match(source, /function expectsGeneratedImages\(prompt\)/);
  assert.match(source, /function responseIndicatesGeneratedImage\(text\)/);
  assert.match(source, /const imageExpected = expectsImages \|\| expectsGeneratedImages\(prompt\)/);
  assert.match(source, /const imageReady = result\.imageFileCount === 0 && result\.galleryReady && \(result\.images\.length > 0 \|\| !imageExpected && !imageClaimed\)/);
  assert.doesNotMatch(source, /Date\.now\(\) - started > 20e3/);
  assert.match(source, /waitForCompletion\(previousTurnCount, assertCompletionConversation, input\.prompt, input\.expectsImages === true \|\| input\.images\.length > 0\)/);
  assert.match(source, /waitForCompletion\(0, assertCompletionConversation, input\.prompt, input\.expectsImages === true\)/);
  assert.match(background, /prompt: isStudio\(provider\) \? task\.prompt : request\.prompt,\s*images: request\.images,\s*expectsImages: true/);
  assert.match(background, /prompt: appendAspectRatioPrompt\(task\.prompt, task\.aspectRatio \?\? "auto"\),\s*images: \[\],\s*expectsImages: true/);
  assert.match(source, /const hasNewTurn = turns\.length > previousTurnCount;/);
  assert.doesNotMatch(source, /result\.images\.length > 0 && result\.hasCurrentGallery/);
});

test("ChatGPT image file cards open their real preview before result writeback", async () => {
  const source = await readFile(new URL("public/contentScript.js", root), "utf8");
  const detector = source.slice(source.indexOf("function imageFilePreviewButtons("), source.indexOf("function extractLatestResult("));
  const buttons = [
    { getAttribute: name => name === "aria-label" ? "打开 r3_c1_enhanced_1024.png 的预览" : "" },
    { getAttribute: name => name === "aria-label" ? "Open preview for tile.webp" : "" },
    { getAttribute: name => name === "aria-label" ? "下载文件" : "" }
  ];
  const context = vm.createContext({});
  vm.runInContext(`${detector}\nthis.detectFiles = imageFilePreviewButtons;`, context);
  assert.equal(context.detectFiles({ querySelectorAll: () => buttons }).length, 2);
  assert.match(source, /img\[alt="\\u56FE\\u7247\\u9884\\u89C8"\], img\[alt\*="Image preview" i\]/);
  assert.match(source, /const fileImages = await collectImageFileSources\(latest\)/);
  assert.match(source, /fileImages\.length === result\.imageFileCount/);
  assert.match(source, /result\.imageFileCount === 0 && result\.galleryReady/);
  assert.match(source, /return \{ \.\.\.result, images: \[\.\.\.new Set\(\[\.\.\.result\.images, \.\.\.fileImages\]\)\]/);
});

test("browser results survive a lost tab mapping after extension reload", async () => {
  const background = await readBackgroundSource();
  assert.match(background, /if \(!ownsTab\) \{[\s\S]*taskRunRepository\.latest\(message\.projectId, message\.taskId\)/);
  assert.match(background, /expectedBrowserConversationMatches\(senderTab\.url, expectedUrl, provider\)/);
  assert.match(background, /tabRegistry\.map\(key, senderTab\.id, senderTab\.url, provider\)/);
  assert.match(background, /if \(message\.type !== "TASK_RESULT" && message\.type !== "TASK_ERROR"\) return false/);
  assert.match(background, /if \(!run \|\| isTerminalRunStatus\(run\.status\)\) return false/);
});

test("extension reload reconstructs recovery state for persisted generating browser tasks", async () => {
  const background = await readBackgroundSource();
  assert.match(background, /for \(const project of await projectRepository\.listProjects\(\)\)/);
  assert.match(background, /const latestRuns = await taskRunRepository\.latestByProject\(project\.id\)/);
  assert.match(background, /!runtime\.active \|\| !\["sending", "submitted", "generating", "delivering"\]\.includes\(runtime\.status\)/);
  assert.match(background, /const conversationUrl = concreteBrowserConversationUrl\(runtime\.conversationUrl, provider\)/);
  assert.match(background, /const storedMessage = browserTaskMessages\.get\(key\)/);
  assert.match(background, /\.\.\.storedMessage/);
  assert.match(background, /phase: "submitted"/);
  assert.match(background, /if \(!queue\.running\.includes\(key\)\) queue\.running\.push\(key\)/);
  assert.match(background, /tabRegistry\.map\(key, void 0, conversationUrl, provider\)/);
  assert.match(background, /pendingMessage\?\.phase === "submitted" && \["preparing_tab", "uploading", "sending"\]\.includes\(message\.status\)/);
});

test("extension startup prunes stale scheduler slots before advancing live tasks", async () => {
  const background = await readBackgroundSource();
  assert.match(background, /async function reconcileSchedulerSnapshot\(\)/);
  assert.match(background, /await reconcileTaskRunProjections\(\)/);
  assert.match(background, /const runtime = resolveTaskRuntime\(task, latestRuns\.get\(task\.id\)\)/);
  assert.match(background, /if \(!runtime\.active\) continue/);
  assert.match(background, /queue = reconcileQueue\(queue, new Set\(liveScopes\.keys\(\)\)\)/);
  assert.match(background, /activeTaskScopes[\s\S]*runningKeys\.has\(entry\[0\]\)/);
  assert.ok(background.includes("startupRecoveryReady = reconcileSchedulerSnapshot()"));
  assert.ok(background.includes("recoverInterruptedApiTasks()"));
  assert.match(background, /isLocalWebMode\(task\.generationMode\) && runtime\.status !== "queued" &&[\s\S]*?isStudio\(task\.generationMode\)[\s\S]*?!concreteBrowserConversationUrl\(runtime\.conversationUrl, localWebProvider\(task\.generationMode\)\)/);
  assert.match(background, /reason: "browser_interrupted"/);
  assert.match(background, /网页任务中断，请先检查平台生成记录，未自动重复提交/);
  assert.match(background, /tabRegistry\.pruneMappings\(liveTaskKeys\)/);
  assert.match(background, /browserTaskMessages\.keys\(\)[\s\S]*!liveTaskKeys\.has\(key\)[\s\S]*browserTaskMessages\.delete\(key\)/);
  assert.match(background, /await tabRegistry\.closeOrphanedManagedTabs\(\)/);
  assert.match(background, /this\.tabs\.query\(\{ groupId: group\.id \}\)/);
});

test("hidden ChatGPT tabs receive page activity signals while reference images upload", async () => {
  const content = await readFile(new URL("public/contentScript.js", root), "utf8");
  assert.match(content, /function signalBackgroundPageActivity\(\)/);
  assert.match(content, /const uploadStartedAt = Date\.now\(\)/);
  assert.match(content, /Date\.now\(\) - uploadStartedAt > 6e4/);
  assert.match(content, /document\.hidden && Date\.now\(\) - lastBackgroundWake > 1500/);
  assert.match(content, /signalBackgroundPageActivity\(\)/);
});

test("ChatGPT result detection wakes on DOM changes instead of relying only on throttled timers", async () => {
  const content = await readFile(new URL("public/contentScript.js", root), "utf8");
  assert.match(content, /async function waitForPageChange\(timeoutMs = 500\)/);
  assert.match(content, /new MutationObserver\(finish\)/);
  assert.match(content, /attributeFilter: \["src", "aria-busy"\]/);
  assert.match(content, /await waitForPageChange\(500\)/);
  assert.match(content, /await waitForPageChange\(200\)/);
  assert.match(content, /await waitForPageChange\(250\)/);
  assert.doesNotMatch(content, /new Promise\(\(resolve\) => setTimeout\(resolve, (?:200|250|500)\)\)/);
});

test("multiple ChatGPT reference images upload sequentially and recognize current file tiles", async () => {
  const content = await readFile(new URL("public/contentScript.js", root), "utf8");
  assert.match(content, /\[data-composer-grid\] \[role="group"\]\[aria-label\]/);
  assert.match(content, /for \(const \[index, image\] of images\.entries\(\)\)/);
  assert.match(content, /expectedAttachmentCount \+= 1/);
  assert.match(content, /countComposerAttachments\(\) < expectedAttachmentCount/);
  assert.match(content, /await waitForStableComposerAttachments\(expectedAttachmentCount, index \+ 1\)/);
  assert.match(content, /\\u7B2C \$\{index \+ 1\} \\u5F20\\u53C2\\u8003\\u56FE/);
});

test("ChatGPT waits for every reference image to finish a stable upload before sending", async () => {
  const content = await readFile(new URL("public/contentScript.js", root), "utf8");
  assert.match(content, /function composerAttachmentSignature\(\)/);
  assert.match(content, /button\[aria-label\^="\\u6253\\u5F00\\u56FE\\u7247\\uFF1A"\]/);
  assert.match(content, /async function waitForStableComposerAttachments\(expectedCount, imageNumber\)/);
  assert.match(content, /attachmentCount === expectedCount && !composerIsUploading\(\)/);
  assert.match(content, /Date\.now\(\) - stableSince >= 3e3/);
  assert.doesNotMatch(content, /naturalWidth > 0/);
  assert.match(content, /if \(removeButtons\.length > 0\) return removeButtons\.length/);
  assert.match(content, /return removeButtons\.map\(\(button\) => button\.getAttribute\("aria-label"\)/);
  assert.match(content, /button\[aria-label\^="\\u79FB\\u9664\\u201C"\]/);
  assert.match(content, /任务开始前已有附件/);
});

test("ChatGPT counts the current remove-by-filename attachment controls exactly once", async () => {
  const content = await readFile(new URL("public/contentScript.js", root), "utf8");
  const section = content.slice(content.indexOf("function countComposerAttachments()"), content.indexOf("function inspectPage()"));
  const labels = ["移除“产品图.jpeg”", "移除“参考图.jpeg”", "Remove “layout.png”"];
  const nodes = labels.map(label => ({
    getAttribute: name => name === "aria-label" ? label : "",
    textContent: "",
    querySelector: () => null
  }));
  const region = {
    querySelector: () => null,
    querySelectorAll: selector => {
      const clauses = [...selector.matchAll(/aria-label([*^])="([^"]+)"/gi)];
      return nodes.filter(node => clauses.some(([, operator, value]) => {
        const label = node.getAttribute("aria-label");
        return operator === "^" ? label.toLowerCase().startsWith(value.toLowerCase()) : label.toLowerCase().includes(value.toLowerCase());
      }));
    }
  };
  const context = vm.createContext({ findComposerRegion: () => region });
  vm.runInContext(`${section}\nthis.readCount = countComposerAttachments; this.readSignature = composerAttachmentSignature;`, context);
  assert.equal(context.readCount(), 3);
  assert.equal(context.readSignature().split("||").length, 3);
});

test("ChatGPT upload selects the file input belonging to the active composer", async () => {
  const content = await readFile(new URL("public/contentScript.js", root), "utf8");
  assert.match(content, /function isVisibleElement\(element\)/);
  assert.match(content, /candidates\.filter\(isVisibleElement\)\.at\(-1\)/);
  assert.match(content, /function findUploadInputs\(\)/);
  assert.match(content, /input instanceof HTMLInputElement && input\.isConnected/);
  assert.match(content, /\[data-testid="upload-photos-input"\][\s\S]*?\[data-testid="upload-media-input"\][\s\S]*?#upload-files/);
  assert.match(content, /const region = findComposerRegion\(\);[\s\S]*?region\.querySelector\(selector\)/);
  assert.match(content, /document\.querySelectorAll\(selector\)/);
  assert.match(content, /candidates\.at\(-1\)/);
});

test("ChatGPT upload fails closed instead of redispatching one image across file inputs", async () => {
  const content = await readFile(new URL("public/contentScript.js", root), "utf8");
  const section = content.slice(content.indexOf("async function resolveUploadInput("), content.indexOf("async function waitForCompletion("));
  const dispatches = [0, 0, 0];
  const inputs = dispatches.map((_value, index) => ({
    files: [],
    dispatchEvent: event => { if (event.type === "change") dispatches[index] += 1; }
  }));
  let now = 0;
  const context = vm.createContext({
    AdapterError: class AdapterError extends Error {
      constructor(reason, message) { super(message); this.reason = reason; }
    },
    DataTransfer: class DataTransfer {
      files = [];
      items = { add: file => this.files.push(file) };
    },
    Date: { now: () => now += 10_000 },
    Event: class Event { constructor(type) { this.type = type; } },
    decodeImage: image => image,
    findUploadInput: () => inputs[0],
    findAttachmentButton: () => null,
    countComposerAttachments: () => 0,
    composerIsUploading: () => false,
    waitForPageChange: async () => {},
    waitForStableComposerAttachments: async () => {},
    document: { hidden: false },
    signalBackgroundPageActivity: () => {}
  });
  vm.runInContext(`${section}\nthis.runUpload = uploadImages;`, context);
  await assert.rejects(context.runUpload([{ name: "product.png" }]), /第 1 张参考图没有出现在 ChatGPT 输入区/);
  assert.deepEqual(dispatches, [1, 0, 0]);
});

test("repeated ChatGPT uploads re-resolve the live input instead of reusing a detached node", async () => {
  const content = await readFile(new URL("public/contentScript.js", root), "utf8");
  const section = content.slice(content.indexOf("async function resolveUploadInput("), content.indexOf("async function waitForCompletion("));
  let attachmentCount = 0;
  const dispatches = [];
  const inputs = [0, 1].map(index => ({
    isConnected: true,
    value: "old",
    files: [],
    dispatchEvent: event => {
      if (event.type !== "change") return;
      dispatches.push(index);
      attachmentCount += 1;
      inputs[index].isConnected = false;
    }
  }));
  const context = vm.createContext({
    AdapterError: class AdapterError extends Error {
      constructor(reason, message) { super(message); this.reason = reason; }
    },
    DataTransfer: class DataTransfer {
      files = [];
      items = { add: file => this.files.push(file) };
    },
    Date,
    Event: class Event { constructor(type) { this.type = type; } },
    decodeImage: image => image,
    findUploadInput: () => inputs.find(input => input.isConnected),
    findAttachmentButton: () => null,
    countComposerAttachments: () => attachmentCount,
    composerIsUploading: () => false,
    waitForPageChange: async () => {},
    waitForStableComposerAttachments: async () => {},
    document: { hidden: false },
    signalBackgroundPageActivity: () => {}
  });
  vm.runInContext(`${section}\nthis.runUpload = uploadImages;`, context);
  await context.runUpload([{ name: "first.png" }]);
  attachmentCount = 0;
  await context.runUpload([{ name: "second.png" }]);
  assert.deepEqual(dispatches, [0, 1]);
  assert.deepEqual(inputs.map(input => input.value), ["", ""]);
});

test("browser tasks keep reference upload and prompt submission in one adapter transaction", async () => {
  const background = await readBackgroundSource();
  const executeTask = background.slice(background.indexOf("async function executeTask"), background.indexOf("async function startWaitingTasks"));
  assert.match(executeTask, /const request = await prepareTaskRequest[\s\S]*?prompt: isStudio\(provider\) \? task\.prompt : request\.prompt,[\s\S]*?images: request\.images,[\s\S]*?startedAt: Date\.now\(\),[\s\S]*?phase: "preparing_tab"\s*\n\s*};/);
  assert.doesNotMatch(executeTask, /world: "MAIN"/);
  assert.doesNotMatch(executeTask, /images: \[\]/);
  const content = await readFile(new URL("public/contentScript.js", root), "utf8");
  assert.match(content, /await uploadImages\(input\.images\)/);
  assert.match(content, /const currentComposer = findComposer\(\)/);
  assert.match(content, /setComposerText\(currentComposer, input\.prompt\)/);
  assert.match(content, /document\.execCommand\("insertText", false, text\)/);
  assert.match(content, /normalizeTurnText\(composerText\(findComposer\(\)\)\) === normalizeTurnText\(input\.prompt\)/);
  assert.doesNotMatch(content, /setComposerText\(page\.composer, input\.prompt\)/);
  assert.doesNotMatch(content, /findUploadInput\(\) \?\? resolvedInput/);
});

test("images can be dropped onto the canvas at the pointer position", async () => {
  const app = await readFile(new URL("src/App.tsx", root), "utf8");
  const manifest = await readFile(new URL("public/manifest.json", root), "utf8");
  assert.match(app, /onDrop=\{async event=>/);
  assert.match(app, /screenToFlowPosition\(\{x:event\.clientX,y:event\.clientY\}\)/);
  assert.match(app, /text\/uri-list/);
  assert.match(manifest, /https:\/\/\*\.oaiusercontent\.com\/\*/);
});

test("trackpad pan works over prompt text and left-drag creates a partial selection box", async () => {
  const app = await readFile(new URL("src/App.tsx", root), "utf8");
  assert.match(app, /selectionOnDrag selectionMode=\{SelectionMode\.Partial\} panOnDrag=\{\[1,2\]\} panOnScroll/);
  assert.match(app, /className="task-prompt nodrag nopan"/);
});

test("the canvas uses the default arrow cursor while idle", async () => {
  const theme = await readFile(new URL("production/pixel-flow-theme.css", root), "utf8");
  assert.match(theme, /\.flow-stage \.react-flow__pane\.selection\{cursor:default\}/);
  assert.match(theme, /\.flow-stage \.react-flow__pane\.dragging\{cursor:grabbing\}/);
});

test("hidden ChatGPT task tabs receive internal refresh signals without foreground activation", async () => {
  const content = await readFile(new URL("public/contentScript.js", root), "utf8");
  const background = await readBackgroundSource();
  assert.match(content, /document\.hidden && Date\.now\(\) - started > 15e3/);
  assert.match(content, /function signalBackgroundPageActivity\(\)/);
  assert.match(content, /window\.dispatchEvent\(new Event\("focus"\)\)/);
  assert.match(content, /document\.dispatchEvent\(new Event\("visibilitychange"\)\)/);
  assert.doesNotMatch(content, /WAKE_TASK_TAB/);
  assert.doesNotMatch(background, /pulseTaskTab|WAKE_TASK_TAB/);
  assert.match(background, /message\.type === "TASK_STATUS" \|\| message\.type === "TASK_RESULT"/);
});

test("Windows API Worker has install, start, uninstall, and health-check scripts", async () => {
  const packageJson = await readFile(new URL("package.json", root), "utf8");
  const server = await readFile(new URL("api-worker/server.mjs", root), "utf8");
  const install = await readFile(new URL("api-worker/install-windows.ps1", root), "utf8");
  const start = await readFile(new URL("api-worker/start-windows.ps1", root), "utf8");
  const uninstall = await readFile(new URL("api-worker/uninstall-windows.ps1", root), "utf8");
  assert.match(packageJson, /api-worker:install:windows/);
  assert.match(packageJson, /api-worker:start:windows/);
  assert.match(packageJson, /api-worker:uninstall:windows/);
  assert.match(install, /\[Environment\]::GetFolderPath\("Startup"\)/);
  assert.match(install, /node-runtime\\node\.exe/);
  assert.match(install, /Node\.js 20 or newer/);
  assert.match(install, /& \$startScript -ForceRestart/);
  assert.match(server, /workerVersion: 2/);
  assert.match(server, /apiModels: PIXEL_FLOW_API_MODELS/);
  assert.match(start, /Invoke-RestMethod -Uri \$healthUrl/);
  assert.match(start, /node-runtime\\node\.exe/);
  assert.match(start, /Test-Path -LiteralPath \$bundledNodePath/);
  assert.match(start, /api-worker\.windows\.pid/);
  assert.match(start, /Get-NetTCPConnection -LocalAddress "127\.0\.0\.1" -LocalPort 43129/);
  assert.match(start, /apiModels -contains "gpt-image-2\.5-sunburst"/);
  assert.match(start, /Stop-Process -Id \$runningProcess\.ProcessId -Force/);
  assert.match(uninstall, /Get-CimInstance Win32_Process/);
  assert.match(uninstall, /CommandLine\.Contains\(\$serverPath\)/);
});

test("macOS API Worker supports double-click startup on Apple Silicon and Intel", async () => {
  const install = await readFile(new URL("api-worker/install.sh", root), "utf8");
  const start = await readFile(new URL("api-worker/start-macos.sh", root), "utf8");
  const launcher = await readFile(new URL("api-worker/start-api-worker.command", root), "utf8");
  for (const source of [install, start]) {
    assert.match(source, /node-runtime\/macos-arm64\/node/);
    assert.match(source, /node-runtime\/macos-x64\/node/);
    assert.match(source, /uname -m/);
  }
  assert.match(start, /curl --fail --silent --show-error/);
  assert.match(start, /api-worker\.macos\.pid/);
  assert.match(start, /nohup "\$node_bin" "\$server_path"/);
  assert.match(launcher, /"\$script_dir\/start-macos\.sh"/);
  assert.match(launcher, /Press Return to close this window/);
});


test("completed images ignore hidden stale stop controls but wait for visible generation", async () => {
  const source = await readFile(new URL("public/contentScript.js", root), "utf8");
  const section = source.slice(source.indexOf("function isResponseGenerating()"), source.indexOf("function generatedImageSource("));
  let buttons = [];
  const context = vm.createContext({ document: { querySelectorAll: () => buttons }, getComputedStyle: b => b.style, stopSelector: "stop" });
  vm.runInContext(`${section};this.isGenerating = isResponseGenerating`, context);
  const button = (overrides = {}) => ({ hidden: false, closest: () => null, style: { display: "block", visibility: "visible" }, getClientRects: () => [{}], ...overrides });
  buttons = [button({ getClientRects: () => [] })];
  assert.equal(context.isGenerating(), false, "completed response can retain a zero-layout stop control");
  buttons = [button({ closest: () => ({}) })];
  assert.equal(context.isGenerating(), false, "inactive aria-hidden composer does not block delivery");
  buttons = [button({ style: { display: "block", visibility: "hidden" } })];
  assert.equal(context.isGenerating(), false);
  buttons.push(button());
  assert.equal(context.isGenerating(), true, "a live visible stop control still blocks partial image delivery");
  assert.match(source, /const isGenerating = isResponseGenerating\(\)/);
});
