import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from "node:util";
import { readdirSync, existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, copyFileSync, lstatSync, unlinkSync } from 'node:fs';
import { join, relative } from 'node:path';

export const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const hashRows = rows => digest(JSON.stringify(rows));
const categories = ['products','references','uploads','results'];
const formats = new Map(Object.entries({'image/jpeg':'jpg','image/jpg':'jpg','image/png':'png','image/webp':'webp','image/gif':'gif','image/avif':'avif','image/bmp':'bmp','image/tiff':'tif','image/heic':'heic'}));
const tables = ['projects','runs','assets'];
function check(ok, msg='Invalid local storage request') { if(!ok) throw Error(msg); }
function safeDirectory(path) {
  if (!existsSync(path)) mkdirSync(path,{recursive:true,mode:0o700});
  check(lstatSync(path).isDirectory(), 'Storage directory is not a regular directory');
}
function prepare(root){
  safeDirectory(root);
  for (const part of ['assets','prompts','config']) safeDirectory(join(root,part));
  for (const group of categories) safeDirectory(join(root,'assets',group));
}
function output(path,bytes) {
  if(existsSync(path)&&lstatSync(path).isFile()&&readFileSync(path,'utf8')===bytes)return;
  const tmp=path+'.'+randomUUID()+'.tmp';
  writeFileSync(tmp,bytes,{flag:'wx',mode:0o600,flush:true});
  renameSync(tmp,path);
}
function assetPath(root,a){
  check(categories.includes(a.group) && /^[a-f0-9]{64}$/.test(a.sha256));
  const folder=join(root,'assets',a.group);
  check(lstatSync(join(root,'assets')).isDirectory() && lstatSync(folder).isDirectory());
  return join(folder,a.sha256+'.'+(formats.get(a.type)||'bin'));
}
function bytesFor(root,a) {
  const path=assetPath(root,a);
  check(lstatSync(path).isFile(),'Invalid asset file');
  const bytes=readFileSync(path);
  check(bytes.length===a.size && digest(bytes)===a.sha256,'Image checksum mismatch');
  return bytes;
}
function validateRecord(table,row){
  check(tables.includes(table) && row && typeof row.id==='string' && row.id.length>0);
  if(table==='projects')check(Array.isArray(row.graph?.nodes)&&Array.isArray(row.graph.edges));
  if(table==='assets')check(Number.isSafeInteger(row.size)&&row.size>=0&&typeof row.type==='string');
}
function preferences(value) {
  check(value && Object.keys(value).every(k=>k==='pixelFlowWorkerPlatforms'));
  const p=value.pixelFlowWorkerPlatforms;
  if(p!==undefined)check(Array.isArray(p)&&p.every(x=>['chatgpt','gemini','midjourney','jimeng'].includes(x)));
  return value;
}
function refs(projects,library){
  const ids=new Set();
  for(const p of projects)for(const n of p.graph.nodes){
    if(n.kind==='image'||n.kind==='result')ids.add(n.assetId);
    for(const it of n.items||[])if(it.assetId)ids.add(it.assetId);
    if(n.upscale?.sourceAssetId)ids.add(n.upscale.sourceAssetId);
    for(const t of n.upscale?.plan?.tiles||[])for(const id of [t.resultAssetId,t.previousResultAssetId])if(id)ids.add(id);
  }
  for(const item of library.media||[])ids.add(item.assetId);
  for(const item of library.prompts||[])if(item.exampleAssetId)ids.add(item.exampleAssetId);
  return ids;
}
function describe(data){
  const ids=new Set(data.assets.map(a=>a.id));
  const missing=[...refs(data.projects,data.library)].filter(id=>!ids.has(id));
  return {projects:data.projects.length,runs:data.runs.length,assets:ids.size,bytes:data.assets.reduce((n,a)=>n+a.size,0),
    missing:missing.length,products:data.library.media.filter(x=>x.kind==='product').length,references:data.library.media.filter(x=>x.kind==='reference').length,
    prompts:data.library.prompts.length,hashes:Object.fromEntries([...tables,'library','config'].map(t=>[t,hashRows(data[t])]))};
}
const schema=`
 CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
 CREATE TABLE projects(id TEXT PRIMARY KEY, document TEXT NOT NULL CHECK(json_valid(document)));
 CREATE TABLE runs(id TEXT PRIMARY KEY, document TEXT NOT NULL CHECK(json_valid(document)));
 CREATE TABLE assets(id TEXT PRIMARY KEY, document TEXT NOT NULL CHECK(json_valid(document)));
 CREATE TABLE receipts(id TEXT PRIMARY KEY, revision INTEGER, bodyHash TEXT);
 CREATE INDEX run_project ON runs(json_extract(document,'$.projectId'));
 CREATE INDEX asset_digest ON assets(json_extract(document,'$.sha256'));
 PRAGMA user_version=1;`;

export class LocalStore {
  constructor(root,create=false,readOnly=false) {
    this.root=root;
    const file=join(root,'pixel-flow.db');
    if(create)check(!existsSync(file),'Refusing to overwrite database');
    else check(existsSync(file)&&lstatSync(file).isFile(),'Missing pixel-flow.db');
    if(!readOnly)prepare(root);
    this.db=new DatabaseSync(file,{readOnly});
    if(!readOnly)this.db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL;');
    if(create)this.db.exec(schema);
    if(this.db.prepare('PRAGMA user_version').get().user_version!==1){this.db.close();throw Error('备份格式不兼容')}
  }
  close(){this.db.close()}
  meta(key){
    const row=this.db.prepare('SELECT value FROM meta WHERE key=?').get(key);
    return row ? JSON.parse(row.value) : undefined;
  }
  set(key,value){
    this.db.prepare('INSERT OR REPLACE INTO meta VALUES(?,?)').run(key,JSON.stringify(value));
  }
  get(table,id){
    check(tables.includes(table)&&typeof id==='string');
    const row=this.db.prepare('SELECT document FROM '+table+' WHERE id=?').get(id);
    return row ? JSON.parse(row.document) : null;
  }
  list(table) {
    check(tables.includes(table));
    return this.db.prepare('SELECT document FROM '+table+' ORDER BY id').all().map(r=>JSON.parse(r.document));
  }
  snapshot(){
    return {revision:this.meta('revision'),projects:this.list('projects'),runs:this.list('runs'),assets:this.list('assets'),library:this.meta('library'),config:this.meta('config')};
  }
  put(table,row,add=false) {
    validateRecord(table,row);
    if(table==='assets') bytesFor(this.root,row);
    this.db.prepare((add?'INSERT':'INSERT OR REPLACE')+' INTO '+table+'(id,document) VALUES (?,?)').run(row.id,JSON.stringify(row));
  }
  mirrors(){
    const lib=this.meta('library');
    const save=(file,x)=>output(join(this.root,file),JSON.stringify(x,null,2)+'\n');
    save('prompts/prompts.json',lib.prompts);
    save('assets/catalog.json',lib.media);
    const names=new Map(lib.media.map(m=>[m.assetId,m.name]));
    const locations=new Map();
    for(const p of this.list('projects'))for(const node of p.graph.nodes){
      const add=(id,name)=>{
        if(!id)return;
        if(name&&!names.has(id))names.set(id,name);
        if(!locations.has(id))locations.set(id,new Set());
        locations.get(id).add(p.name);
      };
      add(node.assetId,node.title);
      for(const item of node.items||[])add(item.assetId,item.title);
    }
    save('assets/index.json',this.list('assets').map(a=>({
      ...a,path:relative(this.root,assetPath(this.root,a)),name:names.get(a.id),canvases:[...(locations.get(a.id)||[])]
    })));
    save('config/preferences.json',this.meta('config'));
    save('config/storage.json',{format:1,database:'pixel-flow.db',images:'assets/<group>/<sha256>.<ext>'});
  }
  audit(){
    check(this.db.prepare('PRAGMA integrity_check').get().integrity_check==='ok','SQLite integrity check failed');
    const s=this.snapshot();
    for(const a of s.assets)bytesFor(this.root,a);
    return {revision:s.revision,...describe(s)};
  }
  atomic(fn){
    this.db.exec('BEGIN IMMEDIATE');
    try{const result=fn();this.db.exec('COMMIT');return result}
    catch(e){this.db.exec('ROLLBACK');throw e}
  }
  install(data,hashes){
    check(!this.meta('revision')&&data.projects.length>0,'Existing database or empty migration');
    this.atomic(()=>{
      for(const t of tables)for(const row of data[t])this.put(t,row,true);
      this.set('library',data.library);this.set('config',preferences(data.config));this.set('revision',1);
      const report=describe(this.snapshot());
      check(!report.missing,'Unresolved image references');
      for(const t of [...tables,'library','config'])check(report.hashes[t]===hashes[t],'Migration mismatch: '+t);
    });
    this.mirrors();
    return this.audit();
  }
  commit({revision,changes,requestId}){
    check(typeof requestId==='string' && requestId.length<=100 && requestId.length>0 && Array.isArray(changes));
    const hash=hashRows(changes);
    const removed=[];
    const result=this.atomic(()=>{
      const old=this.db.prepare('SELECT * FROM receipts WHERE id=?').get(requestId);
      if(old){check(old.bodyHash===hash,'Duplicate request id');return {revision:old.revision}}
      check(this.meta('revision')===revision, 'Storage revision conflict');
      for(const change of changes){
        const {table,op,value,id}=change;
        if(table==='library'){
          check(op==='put'&&Array.isArray(value.media)&&Array.isArray(value.prompts));
          this.set('library',value);
        }else if(table==='config'){
          check(op==='put');this.set('config',preferences(value));
        }else if(op==='delete'){
          check(tables.includes(table)&&typeof id==='string');
          if(table==='assets'){const a=this.get(table,id);if(a)removed.push(a)}
          this.db.prepare('DELETE FROM '+table+' WHERE id=?').run(id);
        }else{
          check(op==='put'||op==='add');
          if(table==='assets'&&op==='put'){const a=this.get(table,value.id);if(a)removed.push(a)}
          this.put(table,value,op==='add');
        }
      }
      if(removed.length||changes.some(c=>c.table==='library'||c.table==='projects')){
        const used=refs(this.list('projects'),this.meta('library'));
        const ids=new Set(this.db.prepare('SELECT id FROM assets').all().map(r=>r.id));
        check([...used].every(id=>ids.has(id)),'图片仍被引用或引用的文件不存在，已撤销本次写入');
      }
      this.set('revision',revision+1);
      this.db.prepare('INSERT INTO receipts VALUES(?,?,?)').run(requestId,revision+1,hash);
      this.db.prepare('DELETE FROM receipts WHERE revision < ?').run(revision-1024);
      return {revision:revision+1};
    });
    // Remove the backing file only after its last reference has been committed.
    for(const a of removed){
      if(!this.db.prepare("SELECT 1 FROM assets WHERE json_extract(document,'$.sha256')=?").get(a.sha256)){
        try{unlinkSync(assetPath(this.root,a))}catch{ /* an orphan is safer than losing a shared image */ }
      }
    }
    if(changes.some(c=>c.table!=='runs')){
      try{this.mirrors()}catch{result.mirrorWarning=true}
    }
    return result;
  }
  backup(dest){
    check(!existsSync(dest),'Backup already exists');
    const pending=dest+'.partial-'+randomUUID();
    prepare(pending);
    const expected=this.audit();
    check(!expected.missing,"Missing referenced images");
    this.db.prepare('VACUUM INTO ?').run(join(pending,'pixel-flow.db'));
    for(const a of this.list('assets')){
      const target=assetPath(pending,a);
      if(!existsSync(target))copyFileSync(assetPath(this.root,a),target);
    }
    const checkDb=new LocalStore(pending);
    try{
      checkDb.mirrors();
      const actual=checkDb.audit();
      check(hashRows(expected)===hashRows(actual),'Backup mismatch');
      output(join(pending,'verification.json'),JSON.stringify(actual,null,2));
    }finally{checkDb.close()}
    renameSync(pending,dest);
    return expected;
  }
}

export function storeBlob(root,group,type,bytes,sha256){
  check(digest(bytes)===sha256,'Upload checksum mismatch');
  const path=assetPath(root,{group,type,sha256});
  if(existsSync(path))bytesFor(root,{group,type,sha256,size:bytes.length});
  else output(path,bytes);
  return {sha256,size:bytes.length};
}
function backupTime(name) {
  const initial = /^initial-(\d{13})$/.exec(name);
  if (initial) return Number(initial[1]);
  const match = /^(?:pixel-flow|before-restore)-(\d{4}-\d\d-\d\dT\d\d)-(\d\d)-(\d\d)-(\d{3})Z$/.exec(name);
  if (!match) return NaN;
  return Date.parse(`${match[1]}:${match[2]}:${match[3]}.${match[4]}Z`);
}

function backupEntry(archive, name) {
  const time = backupTime(name);
  check(Number.isFinite(time) && lstatSync(archive).isDirectory(), '无效的备份目录');
  const folder = join(archive, name);
  const file = join(folder, 'verification.json');
  check(lstatSync(folder).isDirectory() && lstatSync(file).isFile() &&
    lstatSync(join(folder, 'pixel-flow.db')).isFile(), '备份不完整');
  const report = JSON.parse(readFileSync(file, 'utf8'));
  check(report.missing === 0 && Number.isSafeInteger(report.projects) && report.projects > 0 &&
    Number.isSafeInteger(report.assets) && report.assets >= 0 && report.hashes, '无法读取备份信息');
  const kind = name.startsWith('initial-') ? 'migration' : name.startsWith('before-restore-') ? 'safety' : 'manual';
  return {folder,report,entry:{name,time,kind,projects:report.projects,assets:report.assets,checksum:hashRows(report)}};
}

function listBackups(archive) {
  if (!existsSync(archive)) return [];
  check(lstatSync(archive).isDirectory(), '无效的备份目录');
  const items=[];
  for (const name of readdirSync(archive)) {
    if (!Number.isFinite(backupTime(name))) continue;
    try { items.push(backupEntry(archive,name).entry) }
    catch { /* Incomplete copies are never offered for restore. */ }
  }
  return items.sort((a,b)=>b.time-a.time);
}

function requireIdle(runs) {
  check(!runs.some(run=>run.schemaVersion===2 && !['completed','canceled','failed'].includes(run.status)),
    '有未结束的任务，请等待任务完成或选择空闲时的备份');
}

function restoreBackup(store,archive,{name,checksum,revision,requestId}) {
  check(typeof requestId==='string' && requestId.length>0 && requestId.length<=100 && typeof name==='string');
  const last=store.meta('lastRestore');
  if(last?.requestId===requestId){
    check(last.name===name && last.checksum===checksum,'请求编号重复');
    return last;
  }
  check(store.meta('revision')===revision, '数据已有更新，请重新确认恢复');
  requireIdle(store.list('runs'));
  const {folder,report,entry}=backupEntry(archive,name);
  check(entry.checksum===checksum,'所选备份已变化，请重新选择');
  const source=new LocalStore(folder,false,true);
  try {
    check(isDeepStrictEqual(source.audit(),report),'备份校验失败，已停止恢复');
    const target=source.snapshot();
    requireIdle(target.runs);
    preferences(target.config);
    // A verified, independent snapshot must exist before any live data changes.
    const safety='before-restore-'+new Date().toISOString().replace(/[:.]/g,'-');
    store.backup(join(archive,safety));
    const previous=store.list('assets');
    const keep=new Set();
    for (const a of target.assets) {
      const file=assetPath(store.root,a);
      if (keep.has(file)) continue;
      keep.add(file);
      if(!existsSync(file))storeBlob(store.root,a.group,a.type,bytesFor(folder,a),a.sha256);
    }
    const result={requestId,name,checksum,safety,revision:revision+1};
    // Keep the live SQLite handle and revision sequence. A failed transaction
    // retains every old record and all images used by the current canvas.
    store.atomic(()=>{
      check(store.meta('revision')===revision,'数据已有更新，请重新确认恢复');
      for(const table of tables){
        store.db.exec('DELETE FROM '+table);
        for(const row of target[table])store.put(table,row,true);
      }
      store.set('library',target.library);
      store.set('config',target.config);
      store.set('revision',result.revision);
      store.set('lastRestore',result);
      check(isDeepStrictEqual(describe(store.snapshot()).hashes,report.hashes),'写入校验失败，恢复已撤销');
    });
    // Only retire files covered by the safety copy after the commit.
    for (const a of previous) {
      const path=assetPath(store.root,a);
      if(!keep.has(path)&&existsSync(path)){
        try {bytesFor(store.root,a);unlinkSync(path)} catch { /* retain unexpected files */ }
      }
    }
    try {store.mirrors()} catch { result.mirrorWarning=true }
    return result;
  } finally {source.close()}
}

export function storageService(root,extensionId,canRestore=()=>true){
  const active=join(root,'data'), pending=join(root,'.pixel-flow-import');
  const archive=join(root,'backups');
  let live;
  function current(){
    if(!live){
      live=new LocalStore(active);
      try {live.mirrors()}catch(e){live.close();live=undefined;throw e}
    }
    return live;
  }
  function execute(action,data){
    if(action==='status')return existsSync(join(active,'pixel-flow.db'))?{ready:true,revision:current().meta('revision'),backend:'sqlite'}:{ready:false};
    if(action==='begin'){
      check(!existsSync(active),'Local data already present');
      prepare(pending);return {ready:true};
    }
    if(action==='install'){
      check(!existsSync(active),'Local data already present');
      const scratch=new LocalStore(pending,true);
      try{
        const report=scratch.install(data.snapshot,data.hashes);
        safeDirectory(archive);
        scratch.backup(join(archive,'initial-'+Date.now()));
        return report;
      }catch(e){
        scratch.close();
        if(existsSync(join(pending,'pixel-flow.db')))renameSync(join(pending,'pixel-flow.db'),join(pending,'failed-'+Date.now()+'.db'));
        throw e;
      }finally{if(scratch.db.isOpen)scratch.close()}
    }
    if(action==='activate'){
      check(!existsSync(active),'Local data already present');
      const candidate=new LocalStore(pending);
      try{
        const summary=candidate.audit();
        check(!summary.missing&&summary.revision===1&&Object.entries(summary.hashes).every(([k,v])=>data.hashes[k]===v),'Unverified migration');
      }finally{candidate.close()}
      renameSync(pending,active);
      return {ready:true,revision:current().meta('revision')};
    }
    const store=current();
    switch(action){
      case 'snapshot': return store.snapshot();
      case 'audit': return store.audit();
      case 'backups':return listBackups(archive);
      case 'restore': {
        check(canRestore(),'请先关闭其他 Pixel Flow 画布标签页');
        return restoreBackup(store,archive,data);
      }
      case 'restoreReceipt': {
        const receipt=store.meta('lastRestore');
        return receipt?.requestId===data.requestId?receipt:null;
      }
      case 'backup': {
        requireIdle(store.list('runs'));
        safeDirectory(archive);
        const name='pixel-flow-'+new Date().toISOString().replace(/[:.]/g,'-');
        return {name,...store.backup(join(archive,name))};
      }
      case 'read': return data.id===undefined?store.list(data.table):store.get(data.table,data.id);
      case 'library':return store.meta('library');
      case 'config':return store.meta('config');
      case 'image': {
        const a=store.get('assets',data.id);
        return a?bytesFor(active,a):null;
      }
      case 'receipt':return store.db.prepare('SELECT revision FROM receipts WHERE id=?').get(data.requestId)??null;
      case 'commit':return store.commit(data);
      default: throw Error('Unknown storage operation');
    }
  }
  const origin='chrome-extension://'+extensionId;
  const serve=async(req,res)=>{
    const reply=(code,data,extra={})=>{
      const binary=Buffer.isBuffer(data);
      res.writeHead(code,{'Cache-Control':'no-store','Content-Type':binary?'application/octet-stream':'application/json','X-Content-Type-Options':'nosniff',...extra});
      res.end(binary?data:JSON.stringify(data));
    };
    if(req.method!=='POST'||req.headers.host!=='127.0.0.1:'+req.socket.localPort||
        req.headers.origin!==origin||req.headers['x-pixel-flow']!=='storage-v1')return reply(403,{error:'Pixel Flow extension required'});
    try{
      const action=req.url.slice('/storage/'.length);
      const parts=[];let length=0;
      for await(const chunk of req){
        length+=chunk.length;check(length<=256*1024*1024,'Storage request exceeds 256 MiB');parts.push(chunk);
      }
      const bytes=Buffer.concat(parts);
      if(action==='upload'||action==='stage'){
        const dest=action==='stage'?pending:active;
        if(action==='stage')check(!existsSync(active));else current();
        return reply(200,storeBlob(dest,req.headers['x-group'],req.headers['x-type'],bytes,req.headers['x-sha256']));
      }
      const data=JSON.parse(bytes.toString()||'{}');
      if(action==='image'){
        const info=current().get('assets',data.id);
        if(!info)return reply(200,null);
        return reply(200,bytesFor(active,info),{'X-Asset-Info':Buffer.from(JSON.stringify(info)).toString('base64')});
      }
      reply(200,execute(action,data));
    }catch(e){reply(e.message==='Storage revision conflict'?409:400,{error:e.message.slice(0,180)})}
  };
  return {serve,execute,close:()=>live?.close()};
}
