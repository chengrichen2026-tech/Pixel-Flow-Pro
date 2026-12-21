import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { reconcileCanvasNodes } from "../src/canvas-nodes.ts";

const root = new URL("../", import.meta.url);

test("task prompt keeps a local draft and debounces IndexedDB writes", async () => {
  const app = await readFile(new URL("src/App.tsx", root), "utf8");
  assert.match(app, /function TaskPrompt/);
  assert.match(app, /const \[value,setValue\]=useState\(node\.prompt\)/);
  assert.match(app, /window\.setTimeout\(\(\)=>commit\(next\),250\)/);
  assert.match(app, /event\.nativeEvent as InputEvent\)\.isComposing/);
  assert.match(app, /onCompositionStart/);
  assert.match(app, /onCompositionEnd/);
  assert.match(app, /onBlur=\{\(\)=>commit\(\)\}/);
  assert.match(app, /function ProjectFit/);
});

test("task prompt receives focus before task selection refreshes the React Flow node", async () => {
  const app = await readFile(new URL("src/App.tsx", root), "utf8");
  assert.match(app, /className="task-prompt nodrag nopan"/);
  assert.match(app, /onPointerDown=\{event=>event\.stopPropagation\(\)\}/);
  assert.match(app, /onFocus=\{\(\)=>\{if\(!selected\)s\.setSelected\(\[node\.id\]\)\}\}/);
  assert.match(app, /event\.target instanceof Element&&event\.target\.closest\('\.task-prompt'\)/);
});

function task(id = "a", projectId = "p") {
  return { id, type: "task", data: { projectId, prompt: "draft" }, position: { x: 1, y: 2 } };
}

test("prompt saves, selection and another task's progress retain the measured task without stale data", () => {
  const measured = { width: 420, height: 280 };
  const current = [{ ...task(), measured }, task("b")];
  const saved = { ...task(), selected: true, data: { projectId: "p", prompt: "new draft" } };
  const progress = { ...task("b"), data: { projectId: "p", status: "generating" } };
  const [input, other] = reconcileCanvasNodes(current, [saved, progress], new Map());
  assert.deepEqual(input, { ...saved, measured });
  assert.equal(other, progress);
  assert.equal(saved.measured, undefined);
  assert.equal(current[0].data.prompt, "draft");
});

test("measurements stay local to one task and newer dimensions take precedence", () => {
  const current = [{ ...task(), measured: { width: 420, height: 280 } }];
  const next = task();
  for (const fresh of [task("new"), task("a", "other"), { ...next, type: "image" },
    { ...next, measured: { width: 420, height: 356 } }]) {
    assert.equal(reconcileCanvasNodes(current, [fresh], new Map())[0], fresh);
  }
  for (const measured of [undefined, {}, { width: 420 }, { width: 0, height: 200 }]) {
    assert.equal(reconcileCanvasNodes([{ ...task(), measured }], [next], new Map())[0], next);
  }
  const image = { ...next, type: "image" };
  assert.equal(reconcileCanvasNodes([{ ...current[0], type: "image" }], [image], new Map())[0], image);
});

test("task measurements survive both drag previews and pending position writes", () => {
  const measured = { width: 420, height: 280 };
  const drag = { ...task(), measured, dragging: true, position: { x: 100, y: 200 } };
  const pending = new Map([["a", { x: 40, y: 50 }]]);
  const next = task();
  assert.deepEqual(reconcileCanvasNodes([drag], [next], pending)[0], drag);
  const idle = { ...drag, dragging: false };
  assert.deepEqual(reconcileCanvasNodes([idle], [next], pending)[0], { ...next, measured, position: pending.get("a") });
  const switched = task("a", "other");
  assert.equal(reconcileCanvasNodes([drag], [switched], new Map())[0], switched);
});
