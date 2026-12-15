import assert from "node:assert/strict";
import test from "node:test";
import { readBackgroundSource } from "./helpers/background-source.mjs";
import { readFile } from "node:fs/promises";
import { BROWSER_LAUNCH_GAP_MS, MAX_BROWSER_CONCURRENCY, MAX_CONCURRENCY } from "../src/domain/queue.ts";
import { applyTaskMessage } from "../src/background/generation-projector.ts";

const root = new URL("..", import.meta.url);
const source = async (path) => readFile(new URL(path, root), "utf8");

test("image containers are native canvas nodes and fan out into hidden independent tasks", async () => {
  const [types, store, app] = await Promise.all([source("src/types.ts"), source("src/store.ts"), source("src/App.tsx")]);
  assert.match(types, /kind: "image_container"/);
  assert.match(store, /addImageContainer\(position,sourceNodeIds=\[\]\)/);
  assert.match(store, /batchParentTaskId:task\.id/);
  assert.match(store, /hidden:true/);
  assert.match(app, /新建图片容器/);
  assert.match(app, /image-container-card/);
});

test("container children keep five slots and stagger up to five local web launches", async () => {
  const background = await readBackgroundSource();
  assert.equal(MAX_CONCURRENCY, 5);
  assert.equal(MAX_BROWSER_CONCURRENCY, 5);
  assert.equal(BROWSER_LAUNCH_GAP_MS, 6_000);
  assert.match(background, /let browserRunning = activeTeamWebJobs\.size/);
  assert.match(background, /const TEAM_WEB_MAX_CONCURRENCY = 5/);
  assert.match(background, /BROWSER_LAUNCH_GAP_MS - \(Date\.now\(\) - lastBrowserLaunchAt\)/);
  assert.match(background, /async function advanceQueueByMode\(\)/);
  assert.match(background, /isLocalWebMode\(mode\) && browserRunning >= MAX_BROWSER_CONCURRENCY/);
  assert.match(background, /function updateBatchParent\(/);
  assert.match(background, /task\.batchParentTaskId \? findTask\(graph, task\.batchParentTaskId\)/);
});

test("completed container children project the batch parent to a completed runtime", async () => {
  const parent = {
    id: "parent", kind: "task", name: "批量任务", prompt: "", position: { x: 0, y: 0 }, inputEdgeOrder: [], runCount: 0,
    status: "generating", runtimeStatus: "queued",
    batchItems: [
      { id: "item-1", title: "一", status: "completed", taskId: "child-1" },
      { id: "item-2", title: "二", status: "queued", taskId: "child-2" },
    ],
  };
  const child = {
    id: "child-2", kind: "task", name: "子任务", prompt: "", position: { x: 0, y: 0 }, inputEdgeOrder: [], runCount: 0,
    status: "generating", runtimeStatus: "generating", batchParentTaskId: "parent",
  };
  const project = { id: "project", name: "测试", createdAt: 1, updatedAt: 1, graph: { nodes: [parent, child], edges: [] } };
  const next = await applyTaskMessage(
    project,
    { type: "TASK_RESULT", projectId: "project", taskId: "child-2", images: [{ base64: "YQ==", mimeType: "image/png" }] },
    async () => "asset-result",
    { status: "completed" },
  );
  const updated = next.graph.nodes.find(node => node.id === "parent");
  assert.equal(updated.status, "completed");
  assert.equal(updated.runtimeStatus, "completed");
  assert.equal(updated.runCount, 1);
  assert.deepEqual(updated.batchItems.map(item => item.status), ["completed", "completed"]);
});

test("failed batch items expose their details and can be retried without rerunning completed items", async () => {
  const [store, app] = await Promise.all([source("src/store.ts"), source("src/App.tsx")]);
  assert.match(store, /async retryFailedBatch\(taskId\)/);
  assert.match(store, /item\.status==="failed"\|\|item\.status==="manual_action"/);
  assert.match(app, /task-batch-errors/);
  assert.match(app, /只重试失败项/);
  assert.match(store, /runtimeStatus = completed === items\.length \? "completed"/);
});

test("duplicated tasks retain ordered image inputs and are placed without overlap", async () => {
  const store = await source("src/store.ts");
  assert.match(store, /const incoming=p\.graph\.edges\.filter\(edge=>edge\.target===source\.id&&edge\.kind!=="output"\)/);
  assert.match(store, /copiedEdges=ordered\.map\(edge=>\(\{\.\.\.edge,id:id\("edge"\),target:copyId\}\)\)/);
  assert.match(store, /inputEdgeOrder:copiedEdges\.map\(edge=>edge\.id\)/);
  assert.match(store, /source\.position\.y\+360/);
  assert.match(store, /while\(p\.graph\.nodes\.some\(node=>!\(\("hidden" in node\)&&node\.hidden\)/);
  assert.doesNotMatch(store, /position:\{x:source\.position\.x\+36,y:source\.position\.y\+36\}/);
});

test("running a container batch keeps shared images outside the container visible", async () => {
  const app = await source("src/App.tsx");
  assert.match(app, /graph\.nodes\.filter\(n=>n\.kind!=='text'&&!\(\(n\.kind==='task'\|\|n\.kind==='image'\)&&n\.hidden\)\)/);
  assert.doesNotMatch(app, /n\.kind==='image'&&s\.project!\.graph\.edges\.some/);
});

test("every container child sends both its container image and outside shared inputs", async () => {
  const [store, app] = await Promise.all([source("src/store.ts"), source("src/App.tsx")]);
  assert.match(store, /sharedChildEdges=sharedEdges\.map\(sharedEdge=>\(\{\.\.\.sharedEdge,id:id\("edge"\),target:childId\}\)\)/);
  assert.match(store, /inputEdgeOrder:\[\.\.\.sharedChildEdges\.map\(sharedEdge=>sharedEdge\.id\),edge\.id\]/);
  assert.match(store, /children\.flatMap\(child=>\[\.\.\.child\.sharedChildEdges,child\.edge\]\)/);
  assert.doesNotMatch(store, /inputEdgeOrder:\[\.\.\.sharedEdges\.map\(edge=>edge\.id\),edge\.id\]/);
  assert.match(app, /standaloneFirst=\[\.\.\.resolved\.filter\(\(\{source\}\)=>source\?\.kind!==\x27image_container\x27\),\.\.\.resolved\.filter\(\(\{source\}\)=>source\?\.kind===\x27image_container\x27\)\]/);
  assert.match(app, /standaloneFirst\.flatMap<TaskInputPreview>/);
});

test("standalone canvas images keep download controls while container items omit them", async () => {
  const [background, app, styles, icons] = await Promise.all([
    readBackgroundSource(), source("src/App.tsx"), source("src/styles.css"), source("src/icons.tsx"),
  ]);
  assert.match(background, /x: owner\.position\.x \+ 560 \+ existingResults \* 360, y: owner\.position\.y/);
  assert.match(app, /className="result-download nodrag"/);
  assert.doesNotMatch(app, /container-image-download/);
  assert.doesNotMatch(app, /node\.kind==='result'&&data\.url&&<button className="result-download/);
  assert.match(styles, /\.result-download\{position:absolute;top:8px;right:8px;[\s\S]*?opacity:\.8/);
  assert.match(icons, /download: DownloadSimple/);
});

test("container images can be selected and dragged out without moving the container", async () => {
  const [app, styles] = await Promise.all([source("src/App.tsx"), source("src/styles.css")]);
  assert.match(app, /className={`container-item nodrag nopan /);
  assert.match(app, /setSelectedItemId\(item\.id\)/);
  assert.match(app, /application\/x-pixel-flow-container-item/);
  assert.match(app, /点击选中，拖到画布空白处移出容器/);
  assert.match(styles, /\.container-item\.is-selected/);
  assert.match(styles, /\.container-item-remove\{position:absolute;top:5px;right:5px;bottom:auto/);
});

test("generated image titles are numbered without a duplicated generic label", async () => {
  const background = await readBackgroundSource();
  assert.match(background, /title: `(?:生成结果|\\u751F\\u6210\\u7ED3\\u679C)\$\{existingResults \+ 1\}`/);
});

test("image container toolbar uses the approved generated icon asset", async () => {
  const icons = await source("src/icons.tsx");
  const icon = await readFile(new URL("public/icons/image-container.png", root));
  assert.match(icons, /imageContainer: "image-container\.png"/);
  assert.equal(icon.subarray(1, 4).toString(), "PNG");
  assert.ok(icon.length > 1000);
});

test("selected image containers receive clicked product and gallery assets", async () => {
  const [store, nativeLibrary, legacyLibrary, app] = await Promise.all([
    source("src/store.ts"), source("src/AssetLibrary.tsx"), source("production/asset-library.js"), source("src/App.tsx"),
  ]);
  assert.match(store, /addExistingAssetToContainer\(assetId,title,containerId\)/);
  assert.match(store, /items:\[\.\.\.node\.items,\{id:id\("container-item"\),assetId,title\}\]/);
  assert.match(nativeLibrary, /selectedContainerId \? s\.addExistingAssetToContainer/);
  assert.match(nativeLibrary, /已选中图片容器，点击素材直接放入/);
  assert.match(legacyLibrary, /function selectedImageContainerId\(\)/);
  assert.match(legacyLibrary, /已将素材放入选中的图片容器/);
  assert.match(app, /selectedNodeIds\?:string\[\]/);
  assert.match(app, /pixel-flow:canvas-selection-changed/);
  assert.match(app, /selectedNodeIds:\[\.\.\.s\.selected\]/);
});

test("repeated product clicks keep the connected task selected after each project refresh", async () => {
  const [legacyLibrary, commandBridge, store] = await Promise.all([
    source("production/asset-library.js"),
    source("src/canvas-command-bridge.tsx"),
    source("src/store.ts"),
  ]);
  assert.match(
    legacyLibrary,
    /type: "media\.add"/,
    "legacy media calls must enter the typed canvas command bridge",
  );
  assert.match(
    commandBridge,
    /case "media\.add":[\s\S]*addExistingAsset/,
    "the typed command bridge must delegate media writes to the store",
  );
  assert.doesNotMatch(legacyLibrary, /putProject\(|objectStore\("projects", "readwrite"\)/);
  assert.match(store, /let projectReadQueue: Promise<void> = Promise\.resolve\(\)/);
  assert.match(store, /async refresh\(projectId\) \{ return serializeProjectRead/);
  assert.match(store, /async openProject\(projectId\)\{return serializeProjectRead/);
});

test("canvas retries edge rendering after newly inserted nodes are measured", async () => {
  const [app, main] = await Promise.all([
    source("src/App.tsx"),
    source("src/main.tsx"),
  ]);
  assert.match(main, /<ReactFlowProvider><App \/><\/ReactFlowProvider>/);
  assert.match(app, /const nodesInitialized=useNodesInitialized\(\)/);
  assert.match(app, /useUpdateNodeInternals\(\)/);
  assert.match(app, /updateNodeInternals\(nodeIds\)/);
  assert.match(app, /secondFrame=requestAnimationFrame/);
  assert.doesNotMatch(app, /measured:previous\?\.measured/);
  assert.match(app, /\[s\.project,edgeMenu\?\.id,nodesInitialized\]/);
});
