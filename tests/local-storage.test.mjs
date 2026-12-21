import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import http from 'node:http';
import { storageService, LocalStore, digest, storeBlob } from '../tools/pixel-flow-bridge/local-store.mjs';

const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const getHashes = data=>Object.fromEntries(Object.entries(data).map(([k,v])=>[k,digest(JSON.stringify(v))]));
function fixture(t){
  const root = mkdtempSync(join(tmpdir(), 'pf-storage-'));
  const service=storageService(root,'test-id');
  t.after(()=>{service.close();rmSync(root,{recursive:true,force:true})});
  const call=service.execute;
  call('begin');
  const a={id:'a',group:'uploads',type:'image/png',createdAt:123,...storeBlob(join(root,'.pixel-flow-import'),'uploads','image/png',pixel,digest(pixel))};
  const p={id:'p',name:'测试',graph:{nodes:[{id:'i',kind:'image',assetId:'a'}],edges:[]},updatedAt:3};
  const snapshot={projects:[p],assets:[a],runs:[],library:{media:[],prompts:[]},config:{}};
  const hashes=getHashes(snapshot);
  return {root,service,call,a,p,snapshot,hashes,install(){
    const initial=call('install',{snapshot,hashes});
    assert.equal(initial.missing,0);
    call('activate',{hashes});return initial;
  }};
}

test('migration must verify hashes and original bytes before activation',t=>{
  const {root,call,snapshot,hashes}=fixture(t);
  assert.throws(()=>call('install',{snapshot,hashes:{...hashes,projects:'invalid'}}),/mismatch/);
  assert.equal(call('status').ready,false);
  call('install',{snapshot,hashes});
  assert.throws(()=>call('activate',{hashes:{...hashes,runs:'bad'}}),/Unverified/);
  assert.ok(!existsSync(join(root,'data')));
  call('activate',{hashes});
  assert.throws(()=>call('begin'),/already present/);
  assert.deepEqual(call('image',{id:'a'}),pixel);
  assert.throws(()=>storeBlob(join(root,'data'),'../escape','image/png',pixel,digest(pixel)));
});

test('stale writers and conflicting duplicate receipts cannot modify the transaction',t=>{
  const {call,p,install}=fixture(t);install();
  const batch={requestId:'test',revision:1,changes:[{table:'projects',op:'put',value:{...p,name:'new'}}]};
  assert.equal(call('commit',batch).revision,2);
  assert.equal(call('commit',batch).revision,2);
  assert.throws(()=>call('commit',{...batch,requestId:'new'}),/conflict/);
  assert.throws(()=>call('commit',{...batch,changes:[]}),/Duplicate/);
  assert.equal(call('read',{table:'projects',id:p.id}).name,'new');
});

test('invalid asset deletion rolls back all changes; shared images survive until last reference',t=>{
  const {call,a,install}=fixture(t);install();
  const changes=[{op:'add',table:'runs',value:{id:'r'}},{op:'delete',table:'assets',id:'a'}];
  assert.throws(()=>call('commit',{requestId:'bad',revision:1,changes}),/图片/);
  assert.equal(call('read',{table:'runs'}).length,0);
  call('commit',{requestId:'copy',revision:1,changes:[{op:'add',table:'assets',value:{...a,id:'b'}}]});
  call('commit',{requestId:'remove',revision:2,changes:[{op:'delete',table:'assets',id:'b'}]});
  assert.deepEqual(call('image',{id:'a'}),pixel);
  assert.equal(call('audit').assets,1);
});

test('a complete backup can be opened separately and detects changed files',t=>{
  const {root,call,install}=fixture(t);install();
  const result=call('backup');
  const folder=join(root,'backups',result.name);
  const copy=new LocalStore(folder);
  try{
    assert.deepEqual(copy.audit(),call('audit'));
    const uploads=join(folder,'assets','uploads');
    writeFileSync(join(uploads,readdirSync(uploads)[0]),Buffer.alloc(0));
    assert.throws(()=>copy.audit(),/checksum/);
    assert.equal(call('audit').missing,0);
  }finally{copy.close()}
});

test('HTTP client, SQLite, generation repository and binary reads work together',async t=>{
  const {call,service,install,root}=fixture(t);install();
  const server=http.createServer(service.serve);
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>server.close());
  const origin='http://127.0.0.1:'+server.address().port;
  const native=globalThis.fetch;
  const denied=await native(origin+'/storage/snapshot',{method:'POST',headers:{origin:'https://example.com'}});
  assert.equal(denied.status,403);
  t.mock.method(globalThis,'fetch',(url,options)=>native(url.replace('http://127.0.0.1:43128',origin),
    {...options,headers:{...options.headers,origin:'chrome-extension://test-id'}}));
  globalThis.chrome={runtime:{id:'test-id'}};
  t.after(()=>{delete globalThis.chrome});
  const {openDatabase,saveSetting}=await import('../src/storage/disk-database.ts');
  const {ProjectRepository}=await import('../src/storage/project-repository.ts');
  const db=openDatabase(()=>{throw Error('Unexpected fallback')});
  const repo=new ProjectRepository(db);
  await repo.mutateGenerationState('p',async (project,projects,runs)=>{
    const run=await runs.start('p','task1','browser');
    await runs.advance(run.id,'generating',{});
    const assetId=await projects.saveAsset(new Blob([pixel],{type:'image/png'}));
    project.graph.nodes.push({id:'output',kind:'result',assetId});
    return project;
  });
  assert.equal(call('audit').revision,2);
  assert.equal(call('audit').runs,1);
  const id=(await repo.loadProject('p')).graph.nodes.at(-1).assetId;
  const blob=await repo.loadAsset(id);
  assert.equal(blob.type,'image/png');
  assert.deepEqual(Buffer.from(await blob.arrayBuffer()),pixel);
  await saveSetting('library',{prompts:[{id:'p1',content:'sample'}],media:[]});
  assert.equal(JSON.parse(readFileSync(join(root,'data/prompts/prompts.json')))[0].content,'sample');
  await assert.rejects(()=>saveSetting('config',{token:'invalid'}));
  await Promise.all(Array.from({length:4},()=>repo.mutateProject('p',p=>({...p,edits:(p.edits||0)+1}))));
  assert.equal((await repo.loadProject('p')).edits,4);
  await repo.deleteProject('p');
  assert.equal(call('audit').runs,0);
});

function requestFor(call, name, requestId='restore-1'){
  const item=call('backups').find(entry=>entry.name===name);
  return {requestId,name,checksum:item.checksum,revision:call('status').revision};
}

test('history shows complete snapshots only; restoring preserves a usable copy and advances revision',t=>{
  const {call,root,p,install}=fixture(t);
  const first=install();
  const [original]=call('backups');
  assert.equal(original.kind,'migration');
  const folder=join(root,'backups');
  writeFileSync(join(folder,'program-before.tgz'),'ignored');
  assert.equal(call('backups').length,1);
  call('commit',{requestId:'edit',revision:first.revision,changes:[
    {table:'projects',op:'put',value:{...p,name:'after edit'}},
    {table:'library',op:'put',value:{prompts:[{id:'p0',content:'after edit'}],media:[]}},
    {table:'config',op:'put',value:{pixelFlowWorkerPlatforms:['gemini']}}
  ]});
  const edited=call('audit');
  const manual=call('backup');
  assert.equal(call('backups').find(item=>item.name===manual.name).kind,'manual');
  const request=requestFor(call,original.name);
  const result=call('restore',request);
  assert.equal(result.revision,edited.revision+1);
  assert.deepEqual(call('audit').hashes,first.hashes);
  assert.deepEqual(call('restoreReceipt',{requestId:request.requestId}),result);
  assert.deepEqual(call('restore',request),result);
  assert.equal(call('backups').filter(item=>item.kind==='safety').length,1);
  assert.throws(()=>call('commit',{requestId:'stale',revision:edited.revision,changes:[]}),/conflict/);
  call('restore',requestFor(call,result.safety,'undo'));
  assert.deepEqual(call('audit').hashes,edited.hashes);
  assert.equal(call('read',{table:'projects',id:p.id}).name,'after edit');
  assert.equal(JSON.parse(readFileSync(join(root,'data/prompts/prompts.json')))[0].content,'after edit');
});

test('restore recovers removed image bytes and only retires replaced content after the safety backup',t=>{
  const {call,root,p,install}=fixture(t);
  install();
  const original=call('backups')[0];
  const data=join(root,'data');
  const bytes=Buffer.from('new bytes');
  const asset={id:'new',group:'results',type:'image/png',...storeBlob(data,'results','image/png',bytes,digest(bytes))};
  call('commit',{requestId:'edit',revision:1,changes:[
    {op:'put',table:'projects',value:{...p,graph:{nodes:[],edges:[]}}},
    {op:'delete',table:'assets',id:'a'},
    {op:'add',table:'assets',value:asset}
  ]});
  assert.equal(call('image',{id:'a'}),null);
  const {safety}=call('restore',requestFor(call,original.name));
  assert.deepEqual(call('image',{id:'a'}),pixel);
  assert.equal(call('image',{id:'new'}),null);
  assert.deepEqual(readFileSync(join(root,'backups',safety,'assets','results',digest(bytes)+'.png')),bytes);
  call('restore',requestFor(call,safety,'undo'));
  assert.deepEqual(call('image',{id:'new'}),bytes);
});

test('stale, altered or incomplete backups cannot replace active data',t=>{
  const {call,root,install}=fixture(t);
  const original=install();
  const [item]=call('backups');
  const restore=requestFor(call,item.name);
  assert.throws(()=>call('restore',{...restore,revision:0}),/更新/);
  assert.throws(()=>call('restore',{...restore,name:'../data'}));
  assert.throws(()=>call('restore',{...restore,checksum:'stale'}));
  const images=join(root,'backups',item.name,'assets','uploads');
  writeFileSync(join(images,readdirSync(images)[0]),Buffer.alloc(0));
  assert.throws(()=>call('restore',restore),/checksum/);
  assert.deepEqual(call('audit'),original);
  assert.equal(call('backups').length,1);
});

test('active jobs or an unsuccessful safety copy block restore',t=>{
  const {call,install}=fixture(t);
  install();
  const [item]=call('backups');
  call('commit',{requestId:'r',revision:1,changes:[{op:'add',table:'runs',value:{id:'r',schemaVersion:2,status:'generating'}}]});
  assert.throws(()=>call('restore',requestFor(call,item.name)),/未结束/);
  assert.throws(()=>call('backup'),/未结束/);
  call('commit',{requestId:'ended',revision:2,changes:[{op:'delete',table:'runs',id:'r'}]});
  const before=call('audit');
  t.mock.method(LocalStore.prototype,'backup',()=>{throw Error('disk full')});
  assert.throws(()=>call('restore',requestFor(call,item.name)),/disk full/);
  assert.deepEqual(call('audit'),before);
});

test('restore rolls the database back if a write fails part way through',t=>{
  const {call,p,install}=fixture(t);install();
  const [item]=call('backups');
  call('commit',{requestId:'edit',revision:1,changes:[{op:'put',table:'projects',value:{...p,name:'current'}}]});
  const before=call('audit');
  t.mock.method(LocalStore.prototype,'put',()=>{throw Error('interrupted')});
  assert.throws(()=>call('restore',requestFor(call,item.name)),/interrupted/);
  assert.deepEqual(call('audit'),before);
  assert.equal(call('backups').filter(entry=>entry.kind==='safety').length,1);
});
