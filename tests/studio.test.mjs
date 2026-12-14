import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import {readFileSync} from "node:fs";
import {studioAssetSources,connectStudio,recoverableMidjourneyUrl,midjourneyImages,readMjOriginal,shouldRefreshMidjourney} from "../src/background/studio-bridge.ts";
import {safeBrowserUrl,concreteBrowserConversationUrl} from "../src/background/chatgpt-url.ts";
import {TabRegistry} from "../src/background/tab-registry.ts";

const job="d96072ed-97b9-448c-894d-670397fa9ad0";
function adapter(jm,rows=[]) {
  const scope={URL,location:{hostname:jm?"jimeng.jianying.com":"www.midjourney.com"},document:{querySelectorAll:()=>rows},getComputedStyle:()=>({visibility:"visible"})};
  const src=readFileSync(new URL("../src/adapters/studio-content-script.js",import.meta.url),"utf8");
  vm.runInNewContext(src.slice(0,src.indexOf("  chrome.runtime.onMessage.addListener"))+"Object.assign(globalThis,{prepareJimeng,prepareMidjourney,releaseReferences,mjPrompt,recordFor,jimengDetail,midjourneyReady});})();",scope);
  return scope;
}
function mjFixture(draft="",bulk=true) {
  const scope=adapter(false);
  const state={draft,refs:["stale-1","stale-2"],sent:0,panel:false,removed:0};
  const visible={isConnected:true,getClientRects:()=>[1]};
  const send={...visible,type:"submit",click(){state.sent++}};
  class TextArea {
    get value(){return state.draft}
    set value(value){state.draft=value}
    focus(){}
    closest(){return {parentElement:{querySelectorAll:()=>[send]}}}
    dispatchEvent(e){assert.equal(e.type,"input")}
  }
  const editor=Object.assign(new TextArea(),visible);
  const button={...visible,get ariaLabel(){return state.refs.length?"Attachments · Image":"Attachments"},
    click(){state.panel=!state.panel},getAttribute:()=>String(state.panel),
    querySelector(selector){
      assert.match(selector,/Clear all/);
      return bulk?{click(){state.removed+=state.refs.length;state.refs=[]}}:null;
    }};
  const file={dispatchEvent(){
    assert.equal(state.refs.length,0);
    state.refs=this.files.map(f=>f.name);
  }};
  const dialog={...visible,querySelector:()=>file,querySelectorAll(selector){
    if(selector.includes("Remove Image")) return state.refs.map((_,index)=>({click(){state.removed++;state.refs.splice(index,1)}}));
    if(selector.includes("role=group"))return state.refs.map(ref=>({src:"https://example.test/"+ref,complete:true,naturalWidth:640}));
    return [];
  }};
  Object.assign(scope,{HTMLTextAreaElement:TextArea,InputEvent:Event,Event,File,atob,
    setTimeout:fn=>fn(),DataTransfer:class{files=[];items={add:f=>this.files.push(f)}},
    document:{body:{innerText:"Start creating"},querySelectorAll(selector){
      if(selector.startsWith("textarea"))return [editor];
      if(selector.startsWith('button[aria-label^="Attachments'))return [button];
      if(selector.includes("aria-label=Attachments")&&state.panel)return [dialog];
      return [];
    }}});
  const input={prompt:"bottle",ratio:"1:1",images:[{name:"new.png",base64:"YQ=="}]};
  return {state,input,prepare:()=>scope.prepareMidjourney(input,async()=>{}),release:()=>scope.releaseReferences(input.refs)};
}
test("Midjourney replaces unknown attachments with only the current references and sends once",async()=>{
  const f=mjFixture("bottle --ar 1:1");
  const prepared=await f.prepare();
  assert.deepEqual(f.state.refs,["new.png"]);
  assert.equal(f.state.removed,2);
  assert.equal(f.state.panel,false);
  prepared.send();
  assert.throws(prepared.send);
  assert.equal(f.state.sent,1);
  await f.release();
  assert.deepEqual(f.state.refs,[]);
});
test("Midjourney also clears stale images on text-only jobs without a bulk clear button",async()=>{
  const f=mjFixture("",false);
  f.input.images=[];
  (await f.prepare()).send();
  assert.deepEqual(f.state.refs,[]);
  assert.equal(f.state.sent,1);
});
test("Midjourney preserves unrelated text drafts and later manual attachment changes",async()=>{
  const draft=mjFixture("personal notes");
  await assert.rejects(draft.prepare(),/文字草稿/);
  assert.equal(draft.state.removed,0);
  assert.equal(draft.state.draft,"personal notes");
  const f=mjFixture();
  const prepared=await f.prepare();
  f.state.refs=[];
  assert.throws(prepared.send,/附件状态/);
  assert.equal(f.state.sent,0);
  f.state.refs=["manual"];
  await f.release();
  assert.deepEqual(f.state.refs,["manual"]);
});
test("Midjourney recovery follows the nearest failed job across unsubmitted retries only",()=>{
  const url="https://www.midjourney.com/jobs/"+job;
  const retry={provider:"midjourney",status:"failed"};
  const failed={...retry,conversationUrl:url};
  assert.equal(recoverableMidjourneyUrl([failed,retry,retry,{...retry,status:"canceled"}]),url);
  for(const barrier of [{status:"completed"},{status:"generating"},{provider:"jimeng"},{conversationUrl:"https://other.test/jobs/"+job}])
    assert.equal(recoverableMidjourneyUrl([failed,{...retry,...barrier},retry]),undefined);
});
test("Four Midjourney originals accept JPEG after PNG 403 without downloading previews or repeating successful slots",async()=>{
  const requests=[];
  const originalFetch=globalThis.fetch,originalBitmap=globalThis.createImageBitmap;
  try {
    globalThis.createImageBitmap=async()=>({width:2048,height:2048,close(){}});
    globalThis.fetch=async url=>{
      const path=url.split("/").pop();
      requests.push(path);
      if(path.endsWith(".png")&&path!=="0_1.png") return new Response(null,{status:403});
      return new Response(path,{headers:{"content-type":path.endsWith(".png")?"image/png":"image/jpeg"}});
    };
    const files=await midjourneyImages(job);
    assert.deepEqual(files.map(f=>atob(f.base64)),["0_0.jpeg","0_1.png","0_2.jpeg","0_3.jpeg"]);
    assert.equal(requests.length,7);
  } finally {
    globalThis.fetch=originalFetch;
    globalThis.createImageBitmap=originalBitmap;
  }
});
test("Midjourney uses the owned job page, preserves bytes, rejects unrelated pages and invalid slots",async()=>{
  const urls=[];
  const location={origin:"https://www.midjourney.com",pathname:"/jobs/"+job};
  class Reader{readAsDataURL(blob){this.result="data:"+blob.type+";base64,YWJj";this.onload()}}
  const read=vm.runInNewContext("("+readMjOriginal.toString()+")",{location,AbortSignal,FileReader:Reader,
    createImageBitmap:async()=>({width:2048,height:2048,close(){}}),
    fetch:async url=>{urls.push(url);return new Response("abc",{headers:{"content-type":"image/jpeg"}})}});
  assert.equal((await read(job,2)).base64,"YWJj");
  assert.equal(await read(job,4),undefined);
  location.pathname="/jobs/other";
  assert.equal(await read(job,1),undefined);
  assert.deepEqual(urls,["https://cdn.midjourney.com/"+job+"/0_2.jpeg"]);
});
test("Jimeng sends once without depending on the credit toggle or price",async()=>{
 const ctx=adapter(true);
 const visible={getClientRects:()=>[1],isConnected:true};
 const editor={...visible,innerText:"",textContent:"",focus(){}};
 let clicks=0;
 const submit={...visible,click(){clicks++}};
 const root={querySelectorAll(selector){
   assert.doesNotMatch(selector,/switch|积分|price/);
   if(selector.includes("contenteditable"))return [editor];
   if(selector.includes("generator.submit"))return [submit];
   return [];
 }};
 ctx.document={querySelectorAll:sel=>sel.includes("data-generator-type")?[root]:[],execCommand:(_op,_ui,text)=>{editor.textContent=text;return true}};
 const {send}=await ctx.prepareJimeng({prompt:"蓝瓶",images:[],ratio:"auto"},async()=>{});
 send();
 assert.equal(clicks,1);
 submit.disabled=true;
 assert.throws(send);
 assert.equal(clicks,1);
});
test("Only explicit open may activate a provider tab, including team jobs and Gemini downloads",async()=>{
 const worker=readFileSync(new URL("../src/background/service-worker.ts",import.meta.url),"utf8");
 assert.doesNotMatch(worker,/active:\s*true|focused:\s*true|tabs\.highlight/);
 assert.match(worker,/chrome\.tabs\.create\(\{url, active:false\}\)/);
 assert.equal(worker.match(/tabRegistry\.open\(/g).length,1);
 assert.match(worker,/if \(message.type === "OPEN_TASK_TAB"\)[^}]+tabRegistry\.open\(/);
 for(const provider of ["chatgpt","gemini","jimeng","midjourney"]){
   let tab,activations=0;
   const tabs={create:async opts=>(tab={...opts,id:42}),get:async()=>tab,update:async(id,patch)=>{if(patch.active)activations++}};
   const registry=new TabRegistry(tabs);
   await registry.fresh("task",provider);
   assert.equal(tab.active,false);
   await registry.ensure("task",undefined,provider);
   assert.equal(activations,0);
   await registry.open("task",undefined,provider);
   assert.equal(activations,1);
 }
});
test("Midjourney waits for four distinct final slots, not partial or progressive previews",()=>{
 const {midjourneyReady}=adapter(false);
 const image=i=>({src:"https://cdn.midjourney.com/"+job+"/0_"+i+"_640_N.webp"});
 const images=[0,1,2,3].map(image);
 assert.equal(midjourneyReady({id:job,images}),true);
 assert.equal(midjourneyReady({id:job,images:images.slice(1)}),false);
 assert.equal(midjourneyReady({id:job,images:[...images.slice(1),image(1)]}),false);
 assert.equal(midjourneyReady({id:"other",images}),false);
 assert.equal(midjourneyReady({id:job,images:images.map(i=>({src:i.src.replace("_640_N","_progress")}))}),false);
});
test("Jimeng identifies a new record and ignores unrelated history",()=>{
 const row=id=>({dataset:{generatedRecordKey:id},textContent:"测试蓝色瓶子",innerText:"",querySelectorAll:()=>[]});
 const {recordFor}=adapter(true,[row("old"),row("new")]);
 assert.equal(recordFor({baseline:["old"],prompt:"蓝色瓶子"}).id,"new");
 assert.equal(recordFor({baseline:[],prompt:"红苹果"}),undefined);
 assert.throws(()=>recordFor({baseline:[],prompt:"蓝色瓶子"}));
});
test("Midjourney matches one job, rejects cross-job assets, replaces ratio and blocks repeats",()=>{
 const {mjPrompt}=adapter(false);
 assert.equal(mjPrompt("bottle --ar 3:4","1:1"),"bottle --ar 1:1");
 assert.throws(()=>mjPrompt("bottle --repeat 2","auto"));
 const src="https://cdn.midjourney.com/"+job+"/0_2_640_N.webp";
 assert.equal(studioAssetSources("midjourney",src,job)[0],"https://cdn.midjourney.com/"+job+"/0_2.png");
 assert.throws(()=>studioAssetSources("midjourney",src,"other"));
 assert.throws(()=>studioAssetSources("jimeng","https://p1-dreamina-sign.byteimg.com.bad/tos-foo","key"));
});
test("studio uses fresh owned tabs without recycling previous chats",async()=>{
 const tabs={create:async ({url})=>({id:9,url})};
 const registry=new TabRegistry(tabs);
 registry.map("job",8,"https://chatgpt.com/c/1");
 const mapped=await registry.fresh("job","jimeng");
 assert.equal(mapped.conversationUrl,"https://jimeng.jianying.com/ai-tool/home?type=image");
 assert.equal(registry.ownsTab("job",8),false);
 assert.equal(safeBrowserUrl("https://evil.org/","midjourney"),"https://www.midjourney.com/imagine");
 assert.equal(concreteBrowserConversationUrl("https://jimeng.jianying.com/ai-tool/generate?workspace=211","jimeng"),"https://jimeng.jianying.com/ai-tool/generate?workspace=211");
});
test("Only a stalled background Midjourney feed refreshes once and resumes with its prior baseline",async()=>{
  const tab={active:false,status:"complete",url:"https://www.midjourney.com/imagine"};
  const msg={phase:"submitted",browserProvider:"midjourney",submittedAt:1000,baseline:["old"],images:[]};
  assert.ok(shouldRefreshMidjourney(msg,tab,21000));
  assert.ok(!shouldRefreshMidjourney(msg,tab,20999));
  for(const change of [{recordId:job},{feedRefreshed:true},{baseline:null},{phase:"uploading"},{browserProvider:"jimeng"}])
    assert.ok(!shouldRefreshMidjourney({...msg,...change},tab,35000));
  for(const change of [{active:true},{status:"loading"},{url:"https://www.midjourney.com/jobs/"+job}])
    assert.ok(!shouldRefreshMidjourney(msg,{...tab,...change},35000));
  const calls=[],old=globalThis.chrome;
  globalThis.chrome={tabs:{sendMessage:async(_,m)=>{calls.push(m);return {active:false,provider:"midjourney",accepted:true}}}};
  try {
    await connectStudio(8,{...msg,feedRefreshed:true},true);
    assert.deepEqual(calls.map(m=>m.type),["CHECK_STUDIO","RESUME_STUDIO"]);
    assert.deepEqual(calls[1].baseline,["old"]);
  } finally {globalThis.chrome=old}
});
test("watchdog resumes observation only and never submits twice",async()=>{
 const calls=[];let active=true;const prev=globalThis.chrome;
 globalThis.chrome={tabs:{sendMessage:async(_,m)=>{calls.push(m.type);return {active,provider:"jimeng",accepted:true};}}};
 try{
  await connectStudio(1,{browserProvider:"jimeng"},true);
  active=false;
  await connectStudio(1,{browserProvider:"jimeng"},true);
  assert.deepEqual(calls,["CHECK_STUDIO","CHECK_STUDIO","RESUME_STUDIO"]);
 }finally{globalThis.chrome=prev;}
});

test("Midjourney matching ignores old jobs and preserves image ordering",()=>{
  const make=(id,index)=>({pathname:"/jobs/"+id,href:"https://www.midjourney.com/jobs/"+id+"?index="+index,ariaLabel:"Teal bottle",querySelector:()=>index});
  const {recordFor}=adapter(false,[make("old",1),make(job,1),make(job,0)]);
  const row=recordFor({baseline:["old"],prompt:"Teal bottle"});
  assert.equal(row.id,job);
  assert.deepEqual([...row.images],[0,1]);
});
test("Jimeng detail lookup keeps the verified grid image when unavailable",async()=>{
 const {jimengDetail}=adapter(true);
 assert.equal(await jimengDetail(null,"preview"),"preview");
});

test("Gemini returns the full-size file and releases the temporary download listeners",async()=>{
  const {downloadGeminiOriginal}=await import("../src/background/gemini-original.ts");
  const url="https://gemini.google.com/app/example";
  const bytes=new Uint8Array(120000);bytes.set([137,80,78,71]);
  const blob=new Blob([bytes],{type:"image/png"});
  class Link extends EventTarget { click(){} }
  const old=Link.prototype.click;
  const wrapper={querySelector:()=>({naturalWidth:1024,naturalHeight:1024})};
  const fakeURL={createObjectURL:()=>"blob:"+url};
  const create=fakeURL.createObjectURL;
  let cleared=false;
  const button={closest:()=>wrapper,getAttribute:()=>null,click:()=>fakeURL.createObjectURL(blob)};
  const scope={URL:fakeURL,Blob,HTMLAnchorElement:Link,location:{href:url,origin:"https://gemini.google.com"},
    document:{querySelectorAll:()=>[{querySelectorAll:()=>[button]}],addEventListener(){},removeEventListener(){cleared=true;}},
    window:{setTimeout},clearTimeout,btoa,createImageBitmap:async()=>({width:2048,height:2048,close(){}})};
  const download=vm.runInNewContext("("+downloadGeminiOriginal.toString()+")",{...scope,__name:x=>x});
  const result=await download(0,url);
  assert.equal(result.width,2048);
  assert.equal(result.mimeType,"image/png");
  assert.equal(cleared,true);
  assert.equal(fakeURL.createObjectURL,create);
  assert.equal(Link.prototype.click,old);
});

test("Gemini accepts only newly requested platform image downloads",async()=>{
 const {geminiDownloadUrl}=await import("../src/background/gemini-original.ts");
 const since=Date.now(), event={filename:"Gemini_Generated_Image.png",startTime:new Date(since).toISOString(),url:"https://lh3.googleusercontent.com/gg-dl/x"};
 assert.equal(geminiDownloadUrl(event,since),event.url);
 assert.equal(geminiDownloadUrl(event,since+5000),undefined);
 assert.equal(geminiDownloadUrl({...event,url:"https://other.test/gg-dl/x"},since),undefined);
 assert.equal(geminiDownloadUrl({...event,referrer:"https://other.test/"},since),undefined);
});
