import { localMode, storage, type BinaryAsset } from './bridge-client';
import { saveSetting } from './disk-database';
import { db } from '../db';

let cached:string|undefined;
let channel:BroadcastChannel|undefined;
const legacyKey='pixelFlowMvpLibraryV1';

export function libraryText(){
  if(!localMode)return localStorage.getItem(legacyKey);
  if(!cached)throw Error('尚未连接本地资产库');
  return cached;
}

async function refresh(){
  const next=JSON.stringify(await storage('library'));
  if(next===cached)return;
  cached=next;
  window.dispatchEvent(new Event('pixel-flow:library-updated'));
}

export async function writeLibrary(value:object,expected=libraryText()){
  const next=JSON.stringify(value);
  if(localMode){
    await saveSetting('library',value,expected??undefined);
    cached=next;
    channel?.postMessage('library');
  }else localStorage.setItem(legacyKey,next);
  window.dispatchEvent(new Event('pixel-flow:library-updated'));
}

export class EmptyStorageError extends Error {}

export async function connectStorage(){
  if(localMode){
    const state=await storage<{ready:boolean}>('status');
    if(!state.ready)throw new EmptyStorageError('尚未挂载 data/pixel-flow.db，请先恢复完整的数据目录。');
    await refresh();
    const config=await storage<{pixelFlowWorkerPlatforms?:string[]}>('config');
    if(config.pixelFlowWorkerPlatforms)await chrome.storage.local.set(config);
    channel=new BroadcastChannel('pixel-flow:library-v1');
    channel.onmessage=()=>void refresh();
    window.addEventListener('focus',()=>void refresh().catch(()=>{}));
  }
  Object.assign(window,{pixelFlowStorage:{
    libraryText,writeLibrary,
    project:(id:string)=>db.projects.get(id),
    projects:()=>db.projects.orderBy('updatedAt').reverse().toArray(),
    asset:(id:string)=>db.assets.get(id),
    put:(record:BinaryAsset)=>db.assets.put({...record,createdAt:record.createdAt??Date.now()}),
    remove:(id:string)=>db.assets.delete(id)
  }});
}
