import { storage } from './bridge-client';

export type BackupEntry = {
  name: string;
  time: number;
  kind: 'migration' | 'manual' | 'safety';
  projects: number;
  assets: number;
  checksum: string;
};

export function backupLabel(item: BackupEntry) {
  const when = new Date(item.time).toLocaleString('zh-CN', {
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
  });
  const kind = { manual: '', migration: ' · 首次迁移', safety: ' · 恢复前' }[item.kind];
  return `${when} · ${item.projects} 个画布 · ${item.assets} 张图片${kind}`;
}

export const listBackups = () => storage<BackupEntry[]>('backups');

export async function createBackup() {
  return navigator.locks.request('pixel-flow:sqlite-write', () => storage<{name:string}>('backup'));
}

type Receipt = {requestId:string; revision:number; safety:string; mirrorWarning?:boolean};

export async function restoreBackup(item: BackupEntry, revision: number) {
  return navigator.locks.request('pixel-flow:sqlite-write', async () => {
    const status = await chrome.runtime.sendMessage({type:'WEB_IMG_STATUS'});
    if (!status || [status.running,status.waiting,status.activeTabs,status.webJobs].some(n=>n!==0)) {
      throw Error('请等所有任务结束后再恢复。');
    }
    const requestId=crypto.randomUUID();
    const request={requestId,revision,name:item.name,checksum:item.checksum};
    let receipt:Receipt;
    try {
      receipt=await storage<Receipt>('restore',request);
    } catch(error) {
      if (!(error instanceof TypeError || error instanceof DOMException)) throw error;
      // Losing the reply is not a reason to submit a second restore.
      const saved=await storage<Receipt|null>('restoreReceipt',{requestId}).catch(()=>null);
      if(!saved)throw Error('未收到恢复结果。请重新连接后检查画布，避免重复恢复。');
      receipt=saved;
    }
    if(receipt.requestId!==requestId || receipt.revision!==revision+1)throw Error('请重新打开画布核对恢复结果。');
    return receipt;
  });
}
