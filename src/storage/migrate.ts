import { PixelFlowDatabase } from "../db";
import { sendAsset, sha256, storage, type Group, type AssetInfo } from "./bridge-client";
import { LIBRARY_STORAGE_KEY } from "../library";

// This code runs only in the explicitly requested import screen. Do not
// migrate chrome.storage.local wholesale: it also holds account credentials.
async function readSource(db:PixelFlowDatabase) {
  const [projects,runs,keys,config]=await Promise.all([
    db.projects.toArray(),db.runs.toArray(),db.assets.toCollection().primaryKeys(),
    chrome.storage.local.get("pixelFlowWorkerPlatforms")
  ]);
  const library=JSON.parse(localStorage.getItem(LIBRARY_STORAGE_KEY)||'{"prompts":[],"media":[]}');
  if(!Array.isArray(library.prompts)||!Array.isArray(library.media))throw Error("无法读取资产库索引");
  return {projects,runs,keys,library,config};
}

async function migrateLegacy(activate:boolean, initial:{id:string;createdAt:number}) {
  if((await storage<{ready:boolean}>("status")).ready) throw Error("本地数据已存在，禁止覆盖");
  const db=new PixelFlowDatabase();
  try {
    const source=await readSource(db);
    const {projects,runs,keys,library,config}=source;
    if (runs.some(run=>run.schemaVersion===2 && !["completed","failed","canceled"].includes(run.status??"")))
      throw Error("旧版仍有进行中的任务，请先在旧版完成或取消任务。");
    if(!activate)await storage("begin");
    const groups=new Map<string,Group>();
    for(const p of projects)for(const node of p.graph.nodes){
      if(node.kind==="result")groups.set(node.assetId,"results");
      if(node.kind==="task")for(const tile of node.upscale?.plan?.tiles||[]){
        if(tile.resultAssetId)groups.set(tile.resultAssetId,"results");
        if(tile.previousResultAssetId)groups.set(tile.previousResultAssetId,"results");
      }
    }
    for(const m of library.media)groups.set(m.assetId,m.kind==="product"?"products":"references");
    for(const p of library.prompts)if(p.exampleAssetId)groups.set(p.exampleAssetId,"references");
    const assets:AssetInfo[]=[];
    for(let i=0;i<keys.length;i+=5){
      const records=await db.assets.bulkGet(keys.slice(i,i+5));
      assets.push(...await Promise.all(records.map(asset=>{
        if(!asset)throw Error("迁移中图片发生变化");
        return sendAsset(asset,groups.get(asset.id)??"uploads",activate?"check":"stage");
      })));
    }
    if(JSON.stringify(await readSource(db))!==JSON.stringify(source))throw Error("源数据已变更，停止切换");
    const snapshot={projects:projects.length ? projects : [{
      ...initial, name:"我的第一个画布", updatedAt:initial.createdAt, graph:{nodes:[],edges:[]}
    }],runs,assets,library,config};
    const hashes=Object.fromEntries(await Promise.all(Object.entries(snapshot).map(async ([k,v])=>[k,await sha256(new TextEncoder().encode(JSON.stringify(v)).buffer)])));
    return activate ? storage<Record<string,unknown>>("activate",{hashes}) : storage<Record<string,unknown>>("install",{snapshot,hashes});
  } finally {db.close()}
}

// Use the same ID and timestamp for both validation passes on a fresh install.
export function initializeLocalStorage() {
  return navigator.locks.request("pixel-flow:sqlite-write", async()=>{
    const initial={id:"project-"+crypto.randomUUID(),createdAt:Date.now()};
    await migrateLegacy(false, initial);
    await migrateLegacy(true, initial);
    if (!(await storage<{ready:boolean}>("status")).ready) throw Error("数据目录尚未就绪");
  });
}
