import type Dexie from 'dexie';
import type { Table } from 'dexie';
import { fetchImage, localMode, sendAsset, storage, type AssetInfo, type BinaryAsset } from './bridge-client';

type Row = {id:string; [key:string]:unknown};
type TableName = 'projects'|'runs'|'assets';
type Change = {table:TableName|'library'|'config';op:'add'|'put'|'delete';value?:unknown;id?:string};
type Snapshot = Record<TableName,Row[]> & {revision:number;library:unknown;config:unknown};
type Session = { snapshot:Snapshot; changes:Change[] };

async function exclusive<T>(update:(session:Session)=>Promise<T>):Promise<T>{
  return navigator.locks.request('pixel-flow:sqlite-write', async()=>{
    // One immutable revision per callback. A stale writer must never overwrite
    // a newer commit by another extension profile or a restarted service.
    const snapshot=await storage<Snapshot>('snapshot');
    const changes:Change[]=[];
    const value=await update({snapshot,changes});
    if(changes.length){
      const commit={revision:snapshot.revision,requestId:crypto.randomUUID(),changes};
      let result;
      try{ result=await storage<{mirrorWarning?:boolean}>('commit',commit) }
      catch(error){
        // Lost receipt: check this request before replaying only the same batch.
        if(!(error instanceof TypeError || (error instanceof DOMException && error.name==='TimeoutError')))throw error;
        const receipt=await storage<{revision:number}|null>('receipt',{requestId:commit.requestId});
        if(receipt)return value;
        result=await storage<{mirrorWarning?:boolean}>('commit',commit);
      }
      if(result.mirrorWarning)console.warn('已保存 SQLite，目录索引导出失败');
    }
    return value;
  });
}

class DiskTable {
  constructor(private table:TableName,private session?:Session){}
  async get(id:string){
    if(this.table==='assets')return fetchImage(id);
    const row=this.session?this.session.snapshot[this.table].find(r=>r.id===id):await storage<Row|null>('read',{table:this.table,id});
    return row?structuredClone(row):undefined;
  }
  async toArray():Promise<Row[]>{
    if(this.table==='assets')throw Error('Use the image index for asset listings');
    return this.session?structuredClone(this.session.snapshot[this.table]):storage('read',{table:this.table});
  }
  async index():Promise<AssetInfo[]>{
    return this.session?this.session.snapshot.assets as unknown as AssetInfo[]:storage('read',{table:'assets'});
  }
  private async change(op:Change['op'],id:string,value?:unknown) {
    const stage=async({snapshot,changes}:Session)=>{
      const rows=snapshot[this.table],i=rows.findIndex(row=>row.id===id);
      if(op==='add'&&i>=0)throw Error('A record with this id already exists');
      if(op==='delete'){
        if(i>=0)rows.splice(i,1);
        changes.push({table:this.table,op,id});
      }else{
        const asset=value as BinaryAsset;
        const row=this.table==='assets'?await sendAsset(asset,asset.group??'uploads'):structuredClone(value);
        if(i>=0)rows.splice(i,1);
        rows.push(row as Row);
        changes.push({table:this.table,op,value:row});
      }
      return id;
    };
    return this.session?stage(this.session):exclusive(stage);
  }
  add(value:Row){return this.change('add',value.id,value)}
  put(value:Row){return this.change('put',value.id,value)}
  delete(id:string){return this.change('delete',id)}
  async bulkDelete(ids:string[]){
    if(!ids.length)return;
    if(!this.session)return exclusive(async session=>{await new DiskTable(this.table,session).bulkDelete(ids)});
    for(const id of ids)await this.delete(id);
  }
  async bulkGet(ids:string[]){
    const all=this.table==='assets'?await this.index():await this.toArray();
    const byId=new Map(all.map(a=>[a.id,a]));
    return ids.map(id=>byId.get(id));
  }
  orderBy(key:string){
    return {reverse:()=>({toArray:async()=>(await this.toArray()).sort((a,b)=>Number(b[key])-Number(a[key])||(a.id<b.id?1:-1))})};
  }
  where(index:string){
    return {equals:(val:string|string[])=>{
      const toArray=async()=>(await this.toArray()).filter(row=>index==='[projectId+taskId]'?
        row.projectId===val[0]&&row.taskId===val[1]:row[index]===val);
      return {toArray,delete:async()=>{const rows=await toArray();await this.bulkDelete(rows.map(r=>r.id));return rows.length}};
    }};
  }
}

class DiskDatabase {
  projects:DiskTable;
  runs:DiskTable;
  assets:DiskTable;
  constructor(session?:Session){
    this.projects=new DiskTable('projects',session);
    this.runs=new DiskTable('runs',session);
    this.assets=new DiskTable('assets',session);
  }
}

// Keep Dexie available to the explicit migration reader and standalone previews.
// Installed extension contexts always use the same Bridge, including the worker.
export function openDatabase<T extends Dexie>(legacy:()=>T):T{
  return localMode ? new DiskDatabase() as unknown as T : legacy();
}

export function writeTransaction<D extends Dexie,T>(db:D,tables:Table[],fn:(scope:D)=>Promise<T>):Promise<T>{
  if(db instanceof DiskDatabase)return exclusive(session=>fn(new DiskDatabase(session) as unknown as D));
  return db.transaction('rw',tables,()=>fn(db));
}

export async function assetSizes(db:{assets:Table}){
  if(db.assets instanceof DiskTable){
    const entries=await db.assets.index();
    return entries.map(({id,createdAt,size})=>({id,createdAt,blob:{size}}));
  }
  return db.assets.toArray();
}

export async function saveSetting(table:'library'|'config',value:unknown,previous?:string) {
  return exclusive(async({snapshot,changes})=>{
    if(previous!==undefined && JSON.stringify(snapshot[table])!==previous)throw Error('资产库已在其他页面更新，请刷新后重试');
    changes.push({table,op:'put',value});
  });
}
