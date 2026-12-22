import { useEffect, useState } from "react";
import SettingsDialog from "./SettingsDialog";
import { cleanupUnusedAssets, inspectAssetStorage, type AssetStorageReport } from "./storage/asset-cleanup";
import { backupLabel, createBackup, listBackups, restoreBackup, type BackupEntry } from "./storage/backups";
import { storage } from "./storage/bridge-client";
import { storageBackend } from "./storage/bridge-client";
import "./storage-manager.css";

const formatBytes = (bytes: number) => {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
};

type Mode = "home" | "clean" | "restore";
type Notice = {text: string; failed?: boolean};

function errorMessage(error:unknown) {
  const message=error instanceof Error ? error.message : "";
  if (/ENOSPC/.test(message)) return "磁盘空间不足，请释放空间后重试。";
  if (/checksum|mismatch|Missing|ENOENT|integrity/.test(message)) return "数据校验失败，请检查备份和图片文件。";
  return /[\u4e00-\u9fa5]/.test(message) ? message : "操作未完成，请检查本地 Bridge 和磁盘。";
}

export default function StorageManager({onClose}:{onClose:()=>void}) {
  const [report,setReport] = useState<AssetStorageReport|null>(null);
  const [items,setItems] = useState<BackupEntry[]>([]);
  const [mode,setMode] = useState<Mode>("home");
  const [selected,setSelected] = useState("");
  const [revision,setRevision] = useState(0);
  const [busy,setBusy] = useState(false);
  const [notice,setNotice] = useState<Notice|null>(null);
  const chosen=items.find(item=>item.name===selected);

  useEffect(()=>{
    let alive=true;
    if(storageBackend!=="sqlite"){
      inspectAssetStorage().then(usage=>{
        if(alive){setReport(usage);setNotice({text:"当前为浏览器兼容模式。SQLite 备份与恢复需要启动 Bridge。"})}
      }).catch(error=>{if(alive)setNotice({text:errorMessage(error),failed:true})});
      return ()=>{alive=false};
    }
    Promise.all([inspectAssetStorage(),listBackups()]).then(([usage,history])=>{
      if(alive){setReport(usage);setItems(history)}
    }).catch(error=>{if(alive)setNotice({text:errorMessage(error),failed:true})});
    return ()=>{alive=false};
  },[]);

  const confirmClean=()=>{setNotice(null);setMode("clean")};
  const cancel=()=>{setMode("home");setSelected("");setNotice(null)};
  async function perform(action:"backup"|"choose"|"restore"|"clean"){
    if(busy)return;
    setBusy(true);
    setNotice(null);
    try {
      if(action==="choose"){
        const status=await storage<{revision:number}>("status");
        setRevision(status.revision);
        setItems(await listBackups());
        setMode("restore");
      } else if(action==="restore" && chosen){
        setNotice({text:"正在校验备份并保存当前数据，请勿关闭画布。"});
        const result=await restoreBackup(chosen,revision);
        setNotice({text:result.mirrorWarning?"已恢复。索引文件导出失败，请检查磁盘。":"已恢复，正在重新打开画布…"});
        window.location.reload();
        return;
      } else if(action==="backup"){
        setNotice({text:"正在备份并校验图片…"});
        await createBackup();
        setItems(await listBackups());
        setNotice({text:"已备份到本机 backups 文件夹。"});
      } else if(action==="clean"){
        const result=await cleanupUnusedAssets();
        setReport(result.report);
        setMode("home");
        setNotice({text:`已清理 ${result.deletedAssetIds.length} 张图片，释放 ${formatBytes(result.deletedBytes)}`});
      }
    } catch(error){
      if(action==="restore"){setMode("home");setSelected("")}
      setNotice({text:errorMessage(error),failed:true});
    } finally {setBusy(false)}
  }

  return <SettingsDialog className="storage-settings-backdrop" labelledBy="storage-settings-title" busy={busy} onClose={onClose}>
    <section className="storage-settings">
      <header><strong id="storage-settings-title">存储空间</strong><button disabled={busy} onClick={onClose} aria-label="关闭存储空间">×</button></header>
      <div className="storage-backups">
        {mode==="restore" ? <>
          <label htmlFor="restore-snapshot">选择要恢复的备份</label>
          <select disabled={busy} id="restore-snapshot" value={selected} onChange={e=>setSelected(e.target.value)}>
            <option value="" disabled>请选择备份时间</option>
            {items.map(item=><option key={item.name} value={item.name}>{backupLabel(item)}</option>)}
          </select>
          <p className="storage-settings-warning">恢复会替换全部画布、图片和素材库，之后的改动不会合并。恢复前会自动备份当前数据。</p>
          <div className="storage-actions">
            <button disabled={busy} onClick={cancel}>取消</button>
            <button className="primary" disabled={!chosen||busy} onClick={()=>void perform("restore")}>确认恢复</button>
          </div>
        </> : <>
          <strong>{storageBackend==="sqlite"?"备份与恢复":"浏览器存储"} </strong>
          <p className="storage-settings-note">{items.length?`最近备份 · ${backupLabel(items[0])}`:report?"还没有备份。可一次保存全部画布、图片和素材库。":"正在读取备份…"}</p>
          <div className="storage-actions">
            <button className="primary" disabled={busy||mode!=="home"||!report} onClick={()=>void perform("backup")}>立即备份</button>
            <button disabled={busy||mode!=="home"||!items.length} onClick={()=>void perform("choose")}>恢复备份</button>
          </div>
        </>}
      </div>
      {notice&&<p className={notice.failed?"storage-settings-warning":"storage-settings-result"} role={notice.failed?"alert":"status"}>{notice.text}</p>}
      {mode!=="restore"&&<>
        <fieldset><legend>本地占用</legend><dl>
          <div><dt>图片总数</dt><dd>{report?`${report.totalAssets} 张`:"正在统计"}</dd></div>
          <div><dt>总占用</dt><dd>{report?formatBytes(report.totalBytes):"—"}</dd></div>
          <div><dt>保留内容</dt><dd>{report?formatBytes(report.retainedBytes):"—"}</dd></div>
          <div data-cleanable={Boolean(report?.unusedBytes)}><dt>可安全清理</dt><dd>{report?formatBytes(report.unusedBytes):"—"}</dd></div>
        </dl></fieldset>
        {mode==="clean"&&report?<p className="storage-settings-warning">将永久删除 {report.unusedAssets} 张未使用图片，释放 {formatBytes(report.unusedBytes)}。此操作无法撤销。</p>:<p className="storage-settings-note">仅清理未被画布或素材库引用的图片。</p>}
        <footer>
          {mode==="clean"&&<button disabled={busy} onClick={cancel}>取消</button>}
          <button disabled={busy||!report?.unusedAssets} onClick={()=>mode==="clean"?void perform("clean"):confirmClean()}>{mode==="clean"?"确认清理":`清理 ${report?.unusedAssets||0} 张图片`}</button>
        </footer>
      </>}
    </section>
  </SettingsDialog>;
}
