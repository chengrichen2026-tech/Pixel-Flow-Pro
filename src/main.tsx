import React from "react";
import ReactDOM from "react-dom/client";
import "@xyflow/react/dist/style.css";
import { ReactFlowProvider } from "@xyflow/react";
import "./styles.css";
import "./canvas-switcher.css";
import { App, CanvasClipboardShortcuts } from "./App";
import { PixelFlowCodexBridge } from "./codex-bridge";
import { CanvasCommandBridge } from "./canvas-command-bridge";

import { initializeLocalStorage } from "./storage/migrate";
import { EmptyStorageError, connectStorage } from "./storage/local-library";
import { useStore } from "./store";

window.addEventListener("unhandledrejection", event => {
  if(!/storage|存储|已在其他页面更新|Failed to fetch|AbortError|图片仍被引用/i.test(String(event.reason)))return;
  if(document.querySelector("#storage-alert"))return;
  const alert=document.createElement("div");
  alert.id="storage-alert";
  alert.setAttribute("role","alert");
  alert.textContent="本地读写异常。请先复制未保存的提示词，检查 Bridge 后再刷新。";
  alert.style.cssText="position:fixed;bottom:24px;left:50%;transform:translateX(-50%);padding:12px 18px;background:#fff3e6;color:#742b08;z-index:100000;border-radius:10px";
  alert.onclick=()=>alert.remove();
  document.body.append(alert);
});

const root = ReactDOM.createRoot(document.getElementById("root")!);
function FirstRun() {
  const [busy,setBusy]=React.useState(false);
  const [notice,setNotice]=React.useState("");
  async function setup() {
    setBusy(true);
    try {
      await initializeLocalStorage();
      setNotice("本地数据已就绪。请在浏览器扩展管理页重新加载 Pixel Flow，再打开画布。");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "初始化失败，请检查 Bridge 后刷新。");
      setBusy(false);
    }
  }
  return <main style={{maxWidth:540,margin:"12vh auto",padding:24,lineHeight:1.65}}>
    <h1>设置 Pixel Flow 本地存储</h1>
    <p>未找到本地数据库。首次安装可创建空画布。升级会将当前浏览器的旧画布和素材复制到程序同级的 data 目录，并保留原数据。</p>
    <p>如果之前已启用本地存储，请先检查 data 目录或恢复备份。迁移前请关闭其他画布，等待任务结束。</p>
    {!notice && busy && <p role="status">正在复制和校验，请保持页面打开。</p>}
    {notice && <p role="status">{notice}</p>}
    {!busy&&<button style={{padding:"8px 16px"}} onClick={setup}>初始化或迁移旧版数据</button>}
  </main>;
}

async function start() {
  try {
    await connectStorage();
    await useStore.getState().initialize();
  } catch (error) {
    if(error instanceof EmptyStorageError){root.render(<FirstRun/>);return}
    root.render(<div className="loading" role="alert">无法打开本地数据。请检查 Bridge 服务和扩展绑定。当前扩展 ID 为 {chrome.runtime?.id}。<button onClick={()=>location.reload()}>重新连接</button></div>);
    console.error("Local storage initialization failed",error);
    return;
  }
  root.render(<React.StrictMode><PixelFlowCodexBridge/><CanvasCommandBridge/><CanvasClipboardShortcuts/><ReactFlowProvider><App /></ReactFlowProvider></React.StrictMode>);
}
void start();
