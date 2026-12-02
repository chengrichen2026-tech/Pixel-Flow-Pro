import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const root = new URL("../", import.meta.url);

test("upscale retains the original arrows with regular weight and matching toolbar size", async () => {
  const icons = await readFile(new URL("src/icons.tsx", root), "utf8");
  const styles = await readFile(new URL("src/styles.css", root), "utf8");
  const app = await readFile(new URL("src/App.tsx", root), "utf8");
  assert.match(icons, /upscale: ArrowsOut/);
  assert.match(icons, /weight=\{name === "upscale" \? "regular" : "bold"\}/);
  assert.match(icons, /name === "upscale" \? "pf-upscale-icon "/);
  assert.match(styles, /\.toolbar button>\.pf-upscale-icon\{width:25px;height:25px\}/);
  assert.doesNotMatch(icons, /upscale: "upscale\.svg"/);
  assert.match(app, /aria-label="新增图片放大任务"[^]*?s\.addUpscaleTask\(position,s\.selected\)[^]*?<PixelIcon name="upscale"/);
});

test("native canvas restores the original single left icon rail", async () => {
  const app = await readFile(new URL("src/App.tsx", root), "utf8");
  const icons = await readFile(new URL("src/icons.tsx", root), "utf8");
  const styles = await readFile(new URL("src/styles.css", root), "utf8");
  assert.match(app, /native-rail-mark/);
  assert.match(app, /function RailIcon/);
  assert.match(app, /<PixelFlowMark\/>/);
  assert.match(app, /<PixelIcon name="prompt"|<RailIcon kind="prompt"/);
  assert.doesNotMatch(app, /<RailIcon kind="template"/);
  assert.match(icons, /export function PixelFlowMark/);
  assert.match(icons, /product: "product\.png"/);
  assert.match(icons, /reference: "reference\.png"/);
  assert.doesNotMatch(icons, /templateTask|template-task\.png/);
  assert.match(icons, /className=\{`pf-art-icon/);
  assert.doesNotMatch(app, /title="提示词库">词</);
  assert.match(styles, /\.native-library-rail\{top:0;bottom:0;left:0;width:60px/);
  assert.match(styles, /\.native-library-rail \.native-rail-mark\{width:40px;height:40px/);
  assert.match(styles, /\.topbar\{display:none\}/);
});

test("native canvas toolbar returns to the centered bottom position", async () => {
  const app = await readFile(new URL("src/App.tsx", root), "utf8");
  const styles = await readFile(new URL("src/styles.css", root), "utf8");
  assert.match(styles, /\.toolbar\{top:auto;right:auto;bottom:16px/);
  assert.match(styles, /flex-direction:row/);
  assert.match(styles, /transform:translateX\(-50%\)/);
  assert.doesNotMatch(app, /data-action="template-task-create"/);
  assert.match(styles, /\.toolbar button\{flex-basis:44px;width:44px;height:44px\}/);
});

test("canvas exposes a centered quick switcher with search and management actions", async () => {
  const app = await readFile(new URL("src/App.tsx", root), "utf8");
  const styles = await readFile(new URL("src/styles.css", root), "utf8");
  const switcherStyles = await readFile(new URL("src/canvas-switcher.css", root), "utf8");
  assert.match(app, /function CanvasSwitcher/);
  assert.match(app, /aria-haspopup="listbox"/);
  assert.match(app, /className="canvas-switcher__status"/);
  assert.match(app, /name="caretDown" className="canvas-switcher__caret"/);
  assert.match(app, /<header>切换画布<\/header>/);
  assert.match(app, /projects\.length>6&&<input autoFocus aria-label="搜索画布"/);
  assert.match(app, /role="option" aria-selected=/);
  assert.match(app, /className="canvas-switcher__edit"/);
  assert.match(app, /aria-label={`重命名画布 \$\{project\.name\}`}/);
  assert.match(app, /onRename:\(id:string,name:string\)=>Promise<void>/);
  assert.match(switcherStyles, /\.canvas-switcher__item:hover \.canvas-switcher__edit/);
  assert.match(switcherStyles, /\.canvas-switcher__item\[aria-selected="true"\] \.canvas-switcher__edit/);
  assert.match(app, /<PixelIcon name="plus"\/>新建/);
  assert.match(app, /<PixelIcon name="settings"\/>管理/);
  assert.match(app, /onOpen=\{id=>void s\.openProject\(id\)\}/);
  assert.match(app, /pixel-flow:open-canvas-management/);
  assert.match(styles, /\.canvas-switcher\{position:fixed;top:14px;left:calc\(60px \+ \(100vw - 60px\)\/2\)/);
  assert.match(switcherStyles, /\.canvas-switcher__trigger \{[\s\S]*?height: 40px;[\s\S]*?border-radius: 999px/);
  assert.match(switcherStyles, /background: rgba\(252,253,255,\.98\)/);
  assert.match(switcherStyles, /\.canvas-switcher__list:before/);
  assert.match(switcherStyles, /\.canvas-switcher__menu footer button \{[\s\S]*?justify-content: center;[\s\S]*?gap: 8px;[\s\S]*?color: #202328/);
  assert.match(switcherStyles, /footer button:first-child \{[\s\S]*?color: #202328/);
  assert.match(styles, /body\.pf-library-expanded \.canvas-switcher\{left:calc\(296px \+ \(100vw - 296px\)\/2\)\}/);
});

test("management workspace does not stack over the calling sidebar", async () => {
  const panel = await readFile(new URL("src/AssetLibrary.tsx", root), "utf8");
  const source = await readFile(new URL("production/asset-library.js", root), "utf8");
  const styles = await readFile(new URL("src/styles.css", root), "utf8");
  assert.match(panel, /onClose\(\);setTimeout/);
  assert.match(source, /pixel-flow:open-canvas-management/);
  assert.match(source, /pixel-flow:close-legacy-library/);
  assert.match(source, /pixel-flow:native-management-active/);
  assert.match(source, /project-picker select,\.project select/);
  assert.match(styles, /body\.pf-library-management-open \.pf-project-gallery\{display:none!important\}/);
});

test("native rail reuses the exact legacy calling panel", async () => {
  const app = await readFile(new URL("src/App.tsx", root), "utf8");
  const source = await readFile(new URL("production/asset-library.js", root), "utf8");
  const styles = await readFile(new URL("src/styles.css", root), "utf8");
  assert.match(app, /pixel-flow:open-legacy-library/);
  assert.match(source, /window\.addEventListener\("pixel-flow:open-legacy-library"/);
  assert.match(source, /openPanel\(tab\)/);
  assert.match(styles, /body\.pf-library-expanded \.stage\{width:calc\(100vw - 296px\);margin-left:296px\}/);
  assert.match(styles, /body\.pf-library-expanded \.toolbar\{left:calc\(296px \+ \(100vw - 296px\)\/2\)\}/);
});

test("native node chrome matches legacy measured dimensions", async () => {
  const app = await readFile(new URL("src/App.tsx", root), "utf8");
  const styles = await readFile(new URL("src/styles.css", root), "utf8");
  assert.match(styles, /\.react-flow__panel\.react-flow__minimap\{left:12px;bottom:58px;width:148px;height:84px/);
  assert.match(styles, /\.react-flow__panel\.react-flow__controls\{left:12px;bottom:14px/);
  assert.match(styles, /\.task-card\{width:360px;min-height:243px\}/);
  assert.match(styles, /\.task-card header\{height:38px/);
  assert.match(styles, /\.task-inputs\{height:82px/);
  assert.match(styles, /\.task-card>textarea\{height:64px;min-height:64px;/);
  assert.match(styles, /\.task-card footer\{height:44px;/);
  assert.match(app, /<NodeResizer/);
  assert.match(app, /keepAspectRatio/);
  assert.match(app, /width:n\.width\?\?320,height:n\.height\?\?320/);
  assert.match(app, /naturalWidth\/image\.naturalHeight/);
  assert.match(styles, /\.media-node__label\{position:absolute/);
  assert.doesNotMatch(styles, /\.text-node/);
  assert.match(styles, /\.media-resize-handle\.top,\.media-resize-handle\.bottom\.left\{display:none!important\}/);
});

test("connected task images render ordered thumbnails including container items", async () => {
  const app = await readFile(new URL("src/App.tsx", root), "utf8");
  const styles = await readFile(new URL("src/styles.css", root), "utf8");
  assert.match(app, /function taskInputPreviews/);
  assert.match(app, /task\.inputEdgeOrder\.map/);
  assert.match(app, /source\?\.kind==='image_container'/);
  assert.match(app, /className="task-input-thumbnails"/);
  assert.match(app, /<figcaption>图\{index\+1\}<\/figcaption>/);
  assert.match(app, /className="task-batch-summary"/);
  assert.match(styles, /\.task-inputs\{height:auto;min-height:82px/);
  assert.match(styles, /\.task-input-thumbnails figcaption\{/);
  assert.match(styles, /\.task-batch-summary\{display:block/);
  assert.match(app, /`生成结果\$\{Math\.max\(0,resultIndex\)\+1\}`/);
  assert.match(app, /<label className="media-node__label">\{libraryName\}<\/label>/);
});

test("task result edges stay animated and dashed after completion", async () => {
  const app = await readFile(new URL("src/App.tsx", root), "utf8");
  const styles = await readFile(new URL("src/styles.css", root), "utf8");
  assert.match(app, /const output=(?:e|edge)\.kind==='output'/);
  assert.match(app, /animated:output/);
  assert.match(app, /className:output\?'task-result-edge'/);
  assert.match(app, /strokeDasharray:output\?'7 5'/);
  assert.match(app, /node\.kind==='result'&&<Handle type="target" position=\{Position\.Left\}/);
  assert.match(styles, /@keyframes task-result-dash/);
  assert.match(styles, /\.react-flow__edge\.task-result-edge \.react-flow__edge-path\{stroke-dasharray:7 5!important;animation:task-result-dash/);
  assert.match(styles, /\.react-flow__node \.node-handle,.react-flow__node \.react-flow__handle\{z-index:30!important;pointer-events:all!important\}/);
  assert.match(styles, /\.run-button \.pf-utility-icon\{color:#fff!important\}/);
  assert.match(styles, /\.toolbar button:hover\{color:#fff;border-color:var\(--accent\);background:var\(--accent\)\}/);
  assert.match(styles, /\.toolbar button:hover \.pf-art-icon,.native-library-rail button:hover \.pf-art-icon\{filter:brightness\(0\) invert\(1\)\}/);
  assert.match(styles, /\.toolbar button:hover \.pf-utility-icon,.native-library-rail button:hover \.pf-utility-icon\{color:#fff!important\}/);
  assert.match(app, /aria-label="生图模式"/);
  assert.match(app, /\{\(mode==='browser'\|\|mode==='gemini'\)&&!n\.upscale&&<button title="打开真实对话"/);
});
