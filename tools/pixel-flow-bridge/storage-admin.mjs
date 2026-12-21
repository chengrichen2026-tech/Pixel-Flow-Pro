import { resolve, join, dirname } from 'node:path';
import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { LocalStore } from './local-store.mjs';
import { isDeepStrictEqual } from 'node:util';

process.umask(0o077);
const home=resolve(import.meta.dirname,'../../..');
const [action,source]=process.argv.slice(2);
if(action==='pair'){
  if(!/^[a-p]{32}$/.test(source||''))throw Error('请提供已安装 Pixel Flow 的 32 位扩展 ID');
  const folder=resolve(import.meta.dirname,'../../runtime');
  mkdirSync(folder,{recursive:true});
  const tmp=join(folder,randomUUID()+'.tmp');
  writeFileSync(tmp,source+'\n',{mode:0o600,flag:'wx'});
  renameSync(tmp,join(folder,'storage-extension-id'));
  console.log('已保存本机扩展 ID，重启 Bridge 后生效');
}else if((action==='verify'||action==='restore')&&source){
  const dir=resolve(source);
  const dest=join(home,'data');
  if(action==='restore'&&existsSync(dest))throw Error('目标 data 已存在。请先停止服务并将当前目录完整移到安全位置。');
  const meta=JSON.parse(readFileSync(join(dir,'verification.json'),'utf8'));
  const db=new LocalStore(dir);
  try{
    const report=db.audit();
    if(!isDeepStrictEqual(report,meta)||report.missing)throw Error('校验不一致，未恢复任何数据');
    if(action==='restore'){
      const tmp=join(dirname(dest),'.restore-'+randomUUID());
      db.backup(tmp);
      if(existsSync(dest))throw Error('目标目录已存在，拒绝覆盖');
      renameSync(tmp,dest);
    }
    console.log(JSON.stringify({action,ok:true,projects:report.projects,runs:report.runs,assets:report.assets,bytes:report.bytes,missing:report.missing}));
  }finally{db.close()}
}else{
  console.error('用法：node tools/pixel-flow-bridge/storage-admin.mjs verify|restore <完整备份目录> 或 pair <扩展 ID>');
  process.exitCode=2;
}
