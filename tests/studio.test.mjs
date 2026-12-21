import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import {readFileSync} from "node:fs";
import {studioAssetSources,connectStudio,recoverableMidjourneyUrl,midjourneyImages,readMjOriginal,shouldRefreshMidjourney,jimengRecoveryWorkspace} from "../src/background/studio-bridge.ts";
import {safeBrowserUrl,concreteBrowserConversationUrl} from "../src/background/chatgpt-url.ts";
import {TabRegistry,createWebTaskTab} from "../src/background/tab-registry.ts";
import {expectedBrowserConversationMatches} from "../src/background/chatgpt-url.ts";
import {jimengSource,verifyJimengSize} from "../src/background/jimeng-original.ts";
import {geminiNeedsRefresh} from "../src/background/gemini-adapter-bridge.ts";

import {enableHiddenFrames,installSilentDelay,validSilentWait} from "../src/background/silent-web.ts";
import {probeMidjourneyOriginals} from "../src/background/studio-bridge.ts";
import {canRestartMjComposer,acceptsMjEvent,pinnedMjJob} from "../src/background/studio-bridge.ts";
import {studioHasOwnRecord,studioClaimConflict} from "../src/background/studio-bridge.ts";
test("Only the tagged hidden Jimeng workspace measures in-view lazy results and stops on show",()=>{
 const src=readFileSync(new URL("../src/adapters/web-task-render.js",import.meta.url),"utf8");
 class Native{observe(){} disconnect(){} unobserve(){}}
 class DOMRect{constructor(x,y,width,height){Object.assign(this,{left:x,top:y,width,height,right:x+width,bottom:y+height})}}
 const window=new EventTarget(),document=new EventTarget();
 const location=new URL("https://jimeng.jianying.com/ai-tool/generate?workspace=432");
 document.hidden=true;
 Object.assign(window,{IntersectionObserver:Native,top:window,innerWidth:800,innerHeight:600});
 const ctx={window,document,location,URL,DOMRect,performance,setInterval:()=>1,clearInterval};
 for(const fragment of ["","pixel-flow-result-123"]){
   location.hash=fragment;
   vm.runInNewContext(src,ctx);
   assert.equal(window.IntersectionObserver,Native);
 }
 location.hash="pixel-flow-result-432";
 vm.runInNewContext(src,ctx);
 const hits=[];
 const observer=new window.IntersectionObserver(items=>hits.push(...items));
 const result={isConnected:true,closest:()=>true,getBoundingClientRect:()=>new DOMRect(0,500,100,200)};
 observer.observe(result);
 observer.observe({...result,closest:()=>false});
 observer.observe({...result,getBoundingClientRect:()=>new DOMRect(0,720,100,200)});
 for(let i=0;i<2;i++)window.dispatchEvent(new Event("pixel-flow-frame"));
 assert.equal(hits.length,1);
 assert.equal(hits[0].intersectionRatio,.5);
 assert.equal(hits[0].target,result);
 document.hidden=false;document.dispatchEvent(new Event("visibilitychange"));
 assert.equal(window.IntersectionObserver,Native);
});
test("Jimeng starts its initial layout before idle and restores native rendering on activation",()=>{
 const src=readFileSync(new URL("../src/adapters/web-task-render.js",import.meta.url),"utf8");
 class Native {observe(){} unobserve(){} disconnect(){}}
 class Doc extends EventTarget{get hidden(){return true} get visibilityState(){return "hidden"}}
 const document=new Doc(),window=new EventTarget();
 const location=new URL("https://jimeng.jianying.com/ai-tool/generate?workspace=432#pixel-flow-result-432");
 const frame=()=>8;
 Object.assign(window,{IntersectionObserver:Native,ResizeObserver:Native,top:window,requestAnimationFrame:frame,cancelAnimationFrame(){}});
 let tick,frames=0,sizes=0;
 vm.runInNewContext(src,{window,document,location,URL,DOMRect:class{},performance,setInterval:fn=>{tick=fn;return 1},clearInterval});
 const resize=new window.ResizeObserver(entries=>sizes+=entries.length);
 resize.observe({isConnected:true,getBoundingClientRect:()=>({width:240,height:180})});
 window.requestAnimationFrame(()=>frames++);
 tick();tick();
 assert.deepEqual([frames,sizes],[1,1]);
 document.dispatchEvent(new Event("visibilitychange"));
 assert.equal(document.visibilityState,"hidden");
 assert.equal(window.requestAnimationFrame,frame);
 assert.equal(window.ResizeObserver,Native);
});
test("Hidden adapter checks and frames progress even with every renderer timer suspended", async()=>{
 const window=new EventTarget(),document=new EventTarget(),origin="https://jimeng.jianying.com";
 document.hidden=true;
 let count=0,checks=0,callbacks=0;
 const setTimeout=()=>1;
 Object.assign(window,{top:window,setTimeout,requestAnimationFrame:()=>1,cancelAnimationFrame:()=>{}});
 const scope={window,document,location:{origin},performance,clearTimeout,setTimeout,Event,__name:fn=>fn,
   chrome:{runtime:{sendMessage:async msg=>{assert.equal(msg.type,"WEB_IMG_WAIT");checks++;return {elapsed:true}}}}};
 vm.runInNewContext("("+enableHiddenFrames.toString()+")(location.origin);("+installSilentDelay.toString()+")()",scope);
 window.requestAnimationFrame(()=>count++);
 await scope.__pixelFlowDelay(650).then(()=>callbacks++);
 await scope.__pixelFlowDelay(650);
 assert.deepEqual([count,checks,callbacks],[1,2,1]);
 document.hidden=false;
 document.dispatchEvent(new Event("visibilitychange"));
 window.dispatchEvent(new Event("pixel-flow-frame"));
 assert.equal(count,1);
});
test("Only the registered top-level tab on its provider can request a bounded worker timer",()=>{
 const sender={frameId:0,tab:{id:8},url:"https://jimeng.jianying.com/ai-tool/generate?workspace=100"};
 const task={tabId:8,browserProvider:"jimeng"};
 assert.equal(validSilentWait(650,sender,task),true);
 for(const ms of [-1,0,2001,50.5,"650"])assert.equal(validSilentWait(ms,sender,task),false);
 for(const patch of [{tab:{id:9}},{frameId:1},{url:"https://jimeng.jianying.com.example/"}])
   assert.equal(validSilentWait(650,{...sender,...patch},task),false);
 assert.equal(validSilentWait(650,sender),false);
 assert.equal(validSilentWait(650,sender,{...task,browserProvider:"chatgpt"}),false);
});
test("Standard Web-img tabs remain inactive without creating a new window",async()=>{
 const prior=globalThis.chrome;
 const opens=[];
 const tabs={create:async options=>{opens.push(options);return {id:7}}};
 globalThis.chrome={tabs,windows:{create:async()=>assert.fail("unexpected popup")}};
 try{
   for(const provider of ["gemini","jimeng","chatgpt","midjourney"]){
     const {tab}=await createWebTaskTab(safeBrowserUrl(undefined,provider),provider,tabs);
     assert.equal(tab.id,7);
     assert.equal(opens.at(-1).active,false);
   }
 }finally{globalThis.chrome=prior}
});
test("Silent frame fallback drains once, respects cancellation and restores native callbacks on show",()=>{
 const window=new EventTarget(),document=new EventTarget(),origin="https://jimeng.jianying.com";
 document.hidden=true;
 let timer,seq=0,frames=new Map(),calls=0;
 const native=fn=>{frames.set(++seq,fn);return seq};
 Object.assign(window,{top:window,requestAnimationFrame:native,cancelAnimationFrame:id=>frames.delete(id),setTimeout:fn=>{timer=fn;return 1}});
 const enable=vm.runInNewContext("("+enableHiddenFrames.toString()+")",{window,document,location:{origin},performance,clearTimeout,__name:fn=>fn});
 assert.equal(enable("https://other.test"),false);
 assert.equal(enable(origin),true);
 window.requestAnimationFrame(()=>calls++);
 window.cancelAnimationFrame(window.requestAnimationFrame(()=>calls++));
 timer();
 assert.equal(calls,1);
 assert.equal(frames.size,0);
 const id=window.requestAnimationFrame(()=>calls++);
 document.hidden=false;
 document.dispatchEvent(new Event("visibilitychange"));
 assert.equal(window.requestAnimationFrame,native);
 frames.get(id)(100);
 assert.equal(calls,2);
});
test("Jimeng transient editor routes never authorize a different origin or workspace",()=>{
 const host="https://jimeng.jianying.com/ai-tool/";
 for(const suffix of ["generate","generate/","home?type=image","home?type=image&workspace=123"])
  assert.equal(expectedBrowserConversationMatches(host+suffix,undefined,"jimeng"),true);
 for(const wrong of ["https://jimeng.jianying.com.evil/ai-tool/generate",host+"other",host+"generate?workspace=456"])
  assert.equal(expectedBrowserConversationMatches(wrong,host+"generate?workspace=123","jimeng"),false);
 assert.equal(expectedBrowserConversationMatches(host+"home?type=image&workspace=123",host+"generate?workspace=123","jimeng"),true);
});
test("Jimeng download rejects BOTH resized detail and list previews, hostile hosts and mismatched dimensions",()=>{
 const base="https://p3-dreamina-sign.byteimg.com/tos-test/abcd~tplv-";
 for(const suffix of ["aigc_resize_mark:360:360.webp","resize:1920:1080.image","aigc_resize_mark:1080:1080.webp"])
  assert.throws(()=>jimengSource(base+suffix,true));
 assert.throws(()=>jimengSource(base.replace(".com/",".com.evil/"),true));
 assert.equal(jimengSource(base+"origin.png",true),"abcd");
 assert.throws(()=>verifyJimengSize(270,360,270,360));
 assert.throws(()=>verifyJimengSize(1536,1536,270,360));
 verifyJimengSize(1296,1728,270,360);
});
test("Gemini stalled listener resumes only in the owned submitted conversation outside downloads",()=>{
 const tab={id:11,status:"complete",url:"https://gemini.google.com/app/aa12",active:false};
 const m={browserProvider:"gemini",phase:"submitted",tabId:11,submittedAt:1000,previousResponseCount:0};
 assert.equal(geminiNeedsRefresh(m,tab,{submitActive:true},45000),true);
 for(const other of [{phase:"uploading"},{expectedConversationUrl:"https://gemini.google.com/app/bb"},{tabId:8},{feedRefreshCount:3},{lastFeedRefresh:40000}])
  assert.equal(geminiNeedsRefresh({...m,...other},tab,{},45000),false);
 assert.equal(geminiNeedsRefresh(m,tab,{downloading:true},45000),false);
 assert.equal(geminiNeedsRefresh(m,{...tab,active:true},{},45000),false);
});
test("MJ can resume a stalled final grid with a known job id but cannot refresh continuously",()=>{
 const m={browserProvider:"midjourney",phase:"submitted",recordId:"id",submittedAt:1000,baseline:[],feedRefreshed:true,lastFeedRefresh:24000};
 const tab={status:"complete",active:false,url:"https://www.midjourney.com/imagine"};
 assert.equal(shouldRefreshMidjourney(m,tab,50000),false);
 assert.equal(shouldRefreshMidjourney(m,tab,83000),true);
 assert.equal(shouldRefreshMidjourney({...m,feedRefreshCount:4},tab,83000),false);
});

const job="d96072ed-97b9-448c-894d-670397fa9ad0";
const mjWaiting={browserProvider:"midjourney",studioRun:"run1",tabId:23,startedAt:1000,
  phase:"sending",mjAttempt:0,mjStage:"waiting"};
const pinned={...mjWaiting,baseline:[],expectedCount:4,recordId:job,phase:"submitted",mjStage:"observing",
  submittedAt:2000,conversationUrl:"https://www.midjourney.com/jobs/"+job};

test("Studio releases only the composer after pinning the job, keeps five shared browser slots",async()=>{
  const src=readFileSync(new URL("../src/background/service-worker.ts",import.meta.url),"utf8");
  const code=src.slice(src.indexOf("async function advanceQueueByMode()"),src.indexOf("async function updateScheduler(work)"));
  const messages=new Map(),env={studioHasOwnRecord,browserTaskMessages:messages,activeTeamWebJobs:new Map(),
    queue:{running:[],waiting:["m1","j1","m2","j2","m3","j3"]},MAX_CONCURRENCY:5,MAX_BROWSER_CONCURRENCY:5,
    isStudio:()=>true,isLocalWebMode:()=>true,taskSchedulingInfo:async key=>({mode:key[0]==="m"?"midjourney":"jimeng"})};
  const advance=vm.runInNewContext("("+code+")",env);
  await advance();assert.deepEqual([...env.queue.running],["m1","j1"]);
  messages.set("m1",mjWaiting);
  const jim={browserProvider:"jimeng",phase:"submitted",recordId:"a"};
  messages.set("j1",jim);await advance();assert.equal(env.queue.running.length,2);
  messages.set("m1",pinned);jim.recoveryWorkspace="https://jimeng.jianying.com/ai-tool/generate?workspace=123";
  await advance();assert.deepEqual([...env.queue.running],["m1","j1","m2","j2"]);
  messages.set("m2",{...pinned,recordId:"1"+job.slice(1)});
  messages.set("j2",{...jim,recordId:"b",recoveryWorkspace:jim.recoveryWorkspace+"4"});
  await advance();assert.equal(env.queue.running.length,5);assert.deepEqual([...env.queue.waiting],["j3"]);
});
test("Parallel studios reject another card's workspace or job even with identical prompts",()=>{
  const workspace="https://jimeng.jianying.com/ai-tool/generate?workspace=123";
  const jim={browserProvider:"jimeng",recoveryWorkspace:workspace,recordId:"a"};
  const peers=[pinned,jim];
  assert.ok(studioClaimConflict(peers,mjWaiting,pinned));
  assert.ok(!studioClaimConflict(peers,pinned,pinned));
  assert.ok(studioClaimConflict(peers,{browserProvider:"jimeng"},{recordId:"b"},workspace));
  assert.ok(!studioClaimConflict(peers,{browserProvider:"jimeng"},{recordId:"a"},workspace+"4"));
  const next="1"+job.slice(1);
  const links=[job,next].map(id=>({pathname:"/jobs/"+id,href:"https://www.midjourney.com/jobs/"+id,ariaLabel:"test",querySelector:()=>null}));
  assert.equal(adapter(false,links).recordFor({prompt:"test",baseline:[],excludedJobs:[job]}).id,next);
});
test("MJ replaces only a stalled untouched background composer and fences out its late document",()=>{
  const tab={id:23,url:"https://www.midjourney.com/imagine#pixel-flow-create",active:false,status:"complete"};
  assert.ok(canRestartMjComposer(mjWaiting,tab,16000));
  assert.ok(canRestartMjComposer(mjWaiting,{...tab,url:"https://www.midjourney.com/imagine"},16000,true));
  assert.ok(!canRestartMjComposer(mjWaiting,{...tab,url:"https://www.midjourney.com/jobs/"+job},16000,true));
  for(const now of [15999,91000]) assert.ok(!canRestartMjComposer(mjWaiting,tab,now));
  for(const change of [{active:true},{id:19},{status:"loading"},{url:"https://www.midjourney.com/imagine"}])
    assert.ok(!canRestartMjComposer(mjWaiting,{...tab,...change},30000));
  for(const change of [{mjAttempt:1},{mjStage:"editing"},{phase:"uploading"},{submittedAt:2},{recordId:job}])
    assert.ok(!canRestartMjComposer({...mjWaiting,...change},tab,18000));
  const claim={...mjWaiting,type:"TASK_STATUS",status:"sending",mjStage:"editing"};
  assert.ok(acceptsMjEvent(mjWaiting,claim));
  for(const old of [claim,{...claim,type:"TASK_ERROR"}]) assert.ok(!acceptsMjEvent({...mjWaiting,mjAttempt:1},old));
});

test("MJ permits one dispatch and pins one non-baseline ID before accepting a full result",()=>{
  const edit={...mjWaiting,mjStage:"editing"};
  const send={...edit,type:"TASK_STATUS",status:"sending",mjStage:"dispatch",expectedCount:4,baseline:[]};
  assert.ok(acceptsMjEvent(edit,send));
  assert.ok(!acceptsMjEvent(mjWaiting,send));
  const sent={...send,phase:"submitted",submittedAt:2000};
  assert.ok(!acceptsMjEvent(sent,send));
  const found={...pinned,type:"TASK_STATUS",status:"generating"};
  assert.ok(acceptsMjEvent(sent,found));
  for(const event of [{recordId:"bad"},{conversationUrl:"other"},{expectedCount:2},{studioRun:"other"}])
    assert.ok(!acceptsMjEvent(sent,{...found,...event}));
  assert.ok(!acceptsMjEvent({...sent,baseline:[job]},found));
  assert.ok(!acceptsMjEvent(pinned,found));
  assert.ok(!acceptsMjEvent(pinned,{...found,type:"TASK_ERROR"}));
  const result={...pinned,type:"TASK_RESULT",images:[1,2,3,4]};
  assert.ok(acceptsMjEvent(pinned,result));
  for(const change of [{images:[1,2]},{recordId:"other"},{conversationUrl:"other"}])
    assert.ok(!acceptsMjEvent(pinned,{...result,...change}));
});

test("MJ duplicate script injection registers one listener and a revoked editor claim cannot mutate drafts",async()=>{
  const listeners=[];
  const src=readFileSync(new URL("../src/adapters/studio-content-script.js",import.meta.url),"utf8");
  const scope=vm.createContext({location:{hostname:"www.midjourney.com"},chrome:{runtime:{onMessage:{addListener:f=>listeners.push(f)}}}});
  vm.runInContext(src,scope);vm.runInContext(src,scope);
  assert.equal(listeners.length,1);
  const f=mjFixture();
  await assert.rejects(f.scope.prepareMidjourney({...f.input,mjAttempt:0},async(_,detail)=>{
    if(detail.includes("核对输入")) throw Error("revoked");
  }),/revoked/);
  assert.deepEqual([f.state.removed,f.state.sent,f.state.draft],[0,0,""]);
});

test("MJ restarts a lost editor once with the original references and never replays after an edit",async()=>{
  const worker=readFileSync(new URL("../src/background/service-worker.ts",import.meta.url),"utf8");
  const code=worker.slice(worker.indexOf("async function restartMjComposer("),worker.indexOf("async function reconcileBrowserTaskResults("));
  const m={...mjWaiting,mjInputIds:["pic"],prompt:"test",ratio:"1:1"};
  const tab={id:23,status:"complete",active:false,url:"https://www.midjourney.com/imagine#pixel-flow-create"};
  const messages=new Map([["k",m]]),calls=[];
  const restart=vm.runInNewContext("("+code+")",{
    canRestartMjComposer,Date:{now:()=>21000},browserTaskMessages:messages,queue:{running:["k"]},
    tabRegistry:{ownsTab:()=>true,canReloadTab:()=>true},chrome:{tabs:{get:async()=>tab}},schedulerWrites:{run:(_,fn)=>fn()},
    saveBrowserTaskMessages:async()=>calls.push("saved"),reloadTabAndWait:async()=>calls.push("reload"),
    prepareSilentTab:async()=>{},getTaskInputs:()=>[{node:{assetId:"pic"}}],
    projectRepository:{loadProject:async()=>({graph:{nodes:[{generationMode:"midjourney",prompt:"test",aspectRatio:"1:1"}]}})},
    prepareTaskRequest:async()=>({images:[{name:"input"}]}),connectStudio:async(_,msg)=>calls.push([msg.mjAttempt,msg.images[0].name]),
    handlePageTaskMessage:e=>assert.fail(e.detail)
  });
  await restart("k",m);
  await restart("k",messages.get("k"));await restart("k",m);
  assert.deepEqual(calls,["saved","reload",[1,"input"]]);
});

test("Pinned MJ recovery survives a closed creator, coalesces signals and ignores cancelled downloads",async()=>{
  const worker=readFileSync(new URL("../src/background/service-worker.ts",import.meta.url),"utf8");
  const code=worker.slice(worker.indexOf("const mjDownloads="),worker.indexOf("async function restartMjComposer("));
  const m={...pinned},messages=new Map([["k",m]]),results=[];
  let complete,reads=0,now=31000;
  const scope={pinnedMjJob,queue:{running:["k"]},tabRegistry:{ownsTab:()=>true},browserTaskMessages:messages,
    chrome:{tabs:{get:async()=>{throw Error("closed")}}},Date:{now:()=>now},collectingWebImages:new Set(),readMjJobPage:async id=>{
      assert.equal(id,job);reads++;return new Promise(resolve=>{complete=resolve});
    },handlePageTaskMessage:e=>results.push(e)};
  const poll=vm.runInNewContext(code+"\npollMjJob",scope);
  const images=[0,1,2,3].map(i=>({base64:"img"+i,mimeType:"image/png"}));
  const tick=()=>new Promise(resolve=>setImmediate(resolve));
  poll("k",m);poll("k",m,"ready");await tick();assert.equal(reads,1);
  complete(undefined);await tick();assert.equal(results.length,0);
  now+=30000;poll("k",m);complete(images);await tick();
  assert.equal(results.length,1);assert.equal(results[0].conversationUrl,pinned.conversationUrl);
  assert.ok(acceptsMjEvent(m,results[0]));
  now+=30000;poll("k",m);await tick();messages.delete("k");complete(images);await tick();
  assert.equal(results.length,1);
});
function mjPollingFixture() {
  const source=readFileSync(new URL("../src/background/service-worker.ts",import.meta.url),"utf8");
  const code=source.slice(source.indexOf("const mjDownloads="),source.indexOf("async function restartMjComposer("));
  const m={...pinned},messages=new Map([["k",m]]),calls=[],results=[],timers=new Map();
  const available=new Set([0,1,2]);
  let now=m.submittedAt+30000, nextId=0, pages=0;
  const flush=()=>new Promise(resolve=>setImmediate(resolve));
  const scope={pinnedMjJob,queue:{running:["k"]},browserTaskMessages:messages,collectingWebImages:new Set(),
    Date:{now:()=>now},tabRegistry:{ownsTab:()=>true},chrome:{tabs:{get:async()=>({id:m.tabId})}},
    setTimeout(fn,ms){timers.set(++nextId,{fn,at:now+ms});return nextId},
    clearTimeout(id){timers.delete(id)},
    shouldRefreshMidjourney:()=>false,
    probeMidjourneyOriginals:async(id,tab,slots)=>{
      assert.equal(id,job);
      assert.equal(tab,m.tabId);
      for (let i=0;i<4;i++) {
        if(slots.has(i)) continue;
        calls.push(i);
        if(available.has(i)) slots.set(i,{base64:"img"+i,mimeType:"image/jpeg"});
        if(!slots.has(0)) break;
      }
      if(slots.size===4) return [0,1,2,3].map(i=>slots.get(i));
    },
    readMjJobPage:async()=>{pages++},
    handlePageTaskMessage:e=>{results.push(e);messages.delete("k");return true}};
  const poll=vm.runInNewContext(code+"\npollMjJob",scope);
  return {m,messages,calls,results,available,scope,timers,pages:()=>pages,
    poll:(reason)=>poll("k",m,reason),flush,async advance(ms){
      const end=now+ms;
      while(timers.size) {
        const [id,timer]=[...timers].sort((a,b)=>a[1].at-b[1].at)[0];
        if(timer.at>end) break;
        timers.delete(id);now=timer.at;timer.fn();await flush();
      }
      now=end;
    }};
}

test("MJ cached originals get a 3s retry for just the missing slot and one complete result",async()=>{
  const f=mjPollingFixture();
  f.poll();await f.flush();
  assert.equal(f.m.loaded,3);
  assert.equal(f.results.length,0);
  f.available.add(3);
  await f.advance(2999);assert.equal(f.calls.length,4);
  await f.advance(1);
  assert.deepEqual(f.calls,[0,1,2,3,3]);
  assert.equal(f.results.length,1);
  assert.ok(acceptsMjEvent(f.m,f.results[0]));
  assert.equal(f.pages(),0);
  assert.equal(f.timers.size,0);
});

test("MJ handles ready during a pending read even with zero originals, without parallel downloads",async()=>{
  const f=mjPollingFixture();
  f.available.clear();
  f.poll();f.poll("ready");f.poll("ready");await f.flush();
  assert.deepEqual(f.calls,[0]);
  assert.equal(f.timers.size,1);
  for(const i of [0,1,2,3])f.available.add(i);
  await f.advance(3000);
  assert.equal(f.results.length,1);
  assert.deepEqual(f.calls,[0,0,1,2,3]);
});

test("MJ bounds quick checks, does not open extra tabs, and preserves normal job-page fallback",async()=>{
  const f=mjPollingFixture();
  f.poll("ready");await f.flush();await f.advance(30000);
  assert.equal(f.results.length,0);
  assert.equal(f.m.mjFastChecks,5);
  assert.equal(f.calls.length,9);
  assert.equal(f.pages(),0);
  assert.equal(f.timers.size,0);
  f.poll();await f.flush();
  assert.equal(f.pages(),1);
  assert.equal(f.timers.size,0);
});

test("MJ quick checks stop after cancellation, reassignment or loss of tab ownership",async()=>{
  for(const cancel of [f=>f.messages.delete("k"),f=>f.messages.set("k",{...f.m,studioRun:"new"}),
    f=>f.scope.queue.running.length=0,f=>f.scope.tabRegistry.ownsTab=()=>false]) {
    const f=mjPollingFixture();
    f.poll("ready");await f.flush();assert.equal(f.timers.size,1);
    cancel(f);f.available.add(3);await f.advance(3000);
    assert.equal(f.calls.length,4);assert.equal(f.results.length,0);assert.equal(f.timers.size,0);
  }
});

test("MJ does not probe rapidly before readiness and clears a pending timer on completion",async()=>{
  const f=mjPollingFixture();
  f.available.clear();f.poll();await f.flush();
  assert.equal(f.timers.size,0);
  assert.equal(f.pages(),1);
  f.available.add(0);f.poll("ready");await f.flush();
  assert.equal(f.timers.size,1);
  for(const i of [1,2,3])f.available.add(i);
  f.poll("ready");await f.flush();
  assert.equal(f.timers.size,0);
  assert.equal(f.results.length,1);
  await f.advance(30000);
  assert.equal(f.results.length,1);
});

test("MJ empty fast checks cannot extend the 20 minute deadline",async()=>{
  const f=mjPollingFixture();
  f.m.submittedAt-=20*60000-31000;
  f.poll("ready");await f.flush();await f.advance(3000);
  assert.equal(f.results[0].mjReadbackTimeout,true);
  assert.equal(f.calls.length,4);
  assert.equal(f.timers.size,0);
});

test("MJ retry reuses three verified slots in the same run and requests only the missing index",async()=>{
  const before=globalThis.chrome,calls=[],cache=new Map();
  try {
    globalThis.chrome={scripting:{executeScript:async({args})=>{
      const i=args[1];calls.push(i);
      return [{result:i===2 && calls.length<=4?undefined:{base64:"img"+i}}];
    }}};
    assert.equal(await probeMidjourneyOriginals(job,12,cache),undefined);
    assert.equal(cache.size,3);
    const imgs=await probeMidjourneyOriginals(job,13,cache);
    assert.deepEqual(calls,[0,1,2,3,2]);
    assert.deepEqual(imgs.map(i=>i.base64),["img0","img1","img2","img3"]);
  } finally {globalThis.chrome=before;}
});
function adapter(jm,rows=[]) {
  const scope={URL,location:{hostname:jm?"jimeng.jianying.com":"www.midjourney.com"},document:{querySelectorAll:()=>rows},getComputedStyle:()=>({visibility:"visible"})};
  const src=readFileSync(new URL("../src/adapters/studio-content-script.js",import.meta.url),"utf8");
  vm.runInNewContext(src.slice(0,src.indexOf("  chrome.runtime.onMessage.addListener"))+"Object.assign(globalThis,{checkErrors,prepareJimeng,prepareMidjourney,releaseReferences,mjPrompt,recordFor,jimengDetail,midjourneyReady,jimengSources,singleJimengPreview,prepareJimengDownload});})();",scope);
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
  return {state,input,scope,prepare:()=>scope.prepareMidjourney(input,async()=>{}),release:()=>scope.releaseReferences(input.refs)};
}
test("Midjourney submits from a ready composer without waiting for a history grid",async()=>{
 const f=mjFixture();
 f.scope.document.body.innerText="";
 f.input.images=[];
 (await f.prepare()).send();
 assert.equal(f.state.sent,1);
});
test("New Midjourney sessions ignore old matching completed images that loaded late",()=>{
 const link={pathname:"/jobs/"+job,href:"https://www.midjourney.com/jobs/"+job,ariaLabel:"蓝色小熊",
   querySelector:()=>({src:"https://cdn.midjourney.com/"+job+"/0_0_640_N.webp"})};
 const ctx=adapter(false,[link]);
 assert.equal(ctx.recordFor({prompt:"蓝色小熊",baseline:[]}),undefined);
 assert.equal(ctx.recordFor({prompt:"蓝色小熊",baseline:[],recordId:job}).id,job);
});
test("A pending MJ download cannot starve the next scheduled feed refresh",async()=>{
 const worker=readFileSync(new URL("../src/background/service-worker.ts",import.meta.url),"utf8");
 const fragment=worker.slice(worker.indexOf("async function reconcileBrowserTaskResults()"),worker.indexOf("const TEAM_GATEWAY_CHUNK_CHARACTERS")).trim();
 const m={tabId:12,phase:"submitted",browserProvider:"midjourney",recordId:job,baseline:[],submittedAt:1000,startedAt:1000};
 const tab={id:12,url:"https://www.midjourney.com/imagine#pixel-flow-create",active:false,status:"complete"};
 const probes=new Map(),actions=[];
 let now=31500;
 const run=vm.runInNewContext("("+fragment+")",{
   schedulerReady:Promise.resolve(),browserTaskMessages:new Map([["k",m]]),queue:{running:["k"]},
   collectingWebImages:new Set(),teamWebDeliveries:new Set(),isStudio:()=>true,Date:{now:()=>now},
   chrome:{tabs:{get:async()=>tab}},expectedBrowserConversationMatches,shouldRefreshMidjourney,jimengRecoveryWorkspace,
   checkMjOriginals:()=>{probes.set("k",true);actions.push("probe")},mjProbes:probes,
   refreshOwnedWebTask:async()=>{actions.push("reload");return true},connectStudio:async(id,msg,resume)=>{assert.ok(resume);actions.push("resume")},
   handlePageTaskMessage:e=>assert.fail(e.detail)
 });
 await run();probes.clear();now=61500;await run();
 assert.deepEqual(actions,["probe","reload","resume"]);
});
test("Midjourney worker probes only the pinned originals and accepts all four or none",async()=>{
 const before=globalThis.chrome,slots=[];
 let missing=0;
 try {
  globalThis.chrome={scripting:{executeScript:async({target,func,args})=>{
    assert.equal(target.tabId,12);assert.equal(func,readMjOriginal);assert.equal(args[0],job);
    slots.push(args[1]);return [{result:args[1]===missing?undefined:{base64:"data"+args[1]}}];
  }}};
  assert.equal(await probeMidjourneyOriginals("other",12),undefined);
  assert.equal(await probeMidjourneyOriginals(job,12),undefined);
  assert.deepEqual(slots,[0]);missing=2;
  assert.equal(await probeMidjourneyOriginals(job,12),undefined);
  missing=-1;
  assert.equal((await probeMidjourneyOriginals(job,12)).length,4);
 } finally {globalThis.chrome=before}
});
test("Jimeng reveals the exact card's hover download control without opening the detail",async()=>{
 const ctx=adapter(true);
 const events=[];
 Object.assign(ctx,{window:{},PointerEvent:Event,MouseEvent:Event});
 const tile={querySelectorAll:sel=>sel.includes("下载")&&events.includes("mouseover")?[{getAttribute:()=>null}]:[]};
 const img={src:"preview",isConnected:true,closest:()=>tile,getBoundingClientRect:()=>({x:1,y:2,width:100,height:100}),
   dispatchEvent:e=>events.push(e.type),click:()=>assert.fail("must not open detail")};
 assert.equal((await ctx.prepareJimengDownload(img,img.src)).method,"hover");
 assert.ok(events.includes("pointerover"));
});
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
    fetch:async (url,options)=>{assert.equal(options.cache,"no-store");urls.push(url);return new Response("abc",{headers:{"content-type":"image/jpeg"}})}});
  assert.equal((await read(job,2)).base64,"YWJj");
  assert.equal(await read(job,4),undefined);
  location.pathname="/jobs/other";
  assert.equal(await read(job,1),undefined);
  assert.deepEqual(urls,["https://cdn.midjourney.com/"+job+"/0_2.jpeg"]);
});
function jimengComposer() {
 const ctx=adapter(true);
 const visible={getClientRects:()=>[1],isConnected:true};
 const editor={...visible,innerText:"",textContent:"",focus(){}};
 const state={now:0,clicks:0,checked:"true",prices:["0/张"],notice:""};
 ctx.Date={now:()=>state.now};
 ctx.__pixelFlowDelay=async ms=>{state.now+=ms;state.change?.(state)};
 const submit={...visible,click(){state.clicks++}};
 const root={querySelectorAll(selector){
   if(selector.includes("contenteditable"))return [editor];
   if(selector.includes("generator.submit"))return [submit];
   if(selector.includes("0积分畅用"))return state.checked==null?[]:[{...visible,getAttribute:key=>key==="aria-checked"?state.checked:null,click:()=>assert.fail("never change the plan")}];
   if(selector.includes("actual-credits"))return state.prices.map(innerText=>({...visible,innerText}));
   return [];
 }};
 ctx.document={querySelectorAll:sel=>sel.includes("data-generator-type")?[root]:sel.includes("alert")?[{...visible,innerText:state.notice}]:[],execCommand:(_op,_ui,text)=>{editor.textContent=text;return true}};
 const prepare=()=>ctx.prepareJimeng({prompt:"蓝瓶",images:[],ratio:"auto"},async()=>{});
 return {ctx,state,submit,prepare};
}
test("Jimeng waits 1.5s after readiness even on a free page and sends once",async()=>{
 const {state,prepare}=jimengComposer();
 const {send}=await prepare();
 assert.equal(state.now,1500);
 send();
 assert.throws(send,/未重复发送/);
 assert.equal(state.clicks,1);
});
test("Jimeng waits through the initial 4/张 and a checked switch with stale pricing",async()=>{
 const {state,prepare}=jimengComposer();
 state.checked=null;state.prices=["4/张"];
 state.change=s=>{
   if(s.now>=1750)s.checked="true";
   if(s.now>=2250)s.prices=["0/张"];
 };
 const {send}=await prepare();
 assert.ok(state.now>=2250);
 send();
 assert.equal(state.clicks,1);
});
test("Jimeng refuses paid, disabled, absent and ambiguous pricing without toggling",async()=>{
 for(const patch of [{checked:"false"},{checked:null},{prices:[]},{prices:["0/张","4/张"]},{prices:["10/张"]},{prices:["0.1/张"]},{prices:["0/张 5/张"]}]){
   const {state,prepare}=jimengComposer();
   Object.assign(state,patch);
   await assert.rejects(prepare,/未提交/);
   assert.equal(state.clicks,0);
   assert.ok(state.now>=13500);
 }
});
test("Jimeng rechecks the current price, switch and button after the worker acknowledges",async()=>{
 for(const change of [(s,b)=>b.disabled=true,s=>s.checked="false",s=>s.prices=["4/张"]]){
   const {state,prepare,submit}=jimengComposer();
   const {send}=await prepare();
   change(state,submit);
   assert.throws(send,/未提交/);
   assert.equal(state.clicks,0);
 }
});
test("Jimeng reports credit notices only while awaiting a new record, still respects login",()=>{
 const {ctx,state}=jimengComposer();
 state.notice="积分不足";
 assert.doesNotThrow(()=>ctx.checkErrors(false));
 assert.throws(()=>ctx.checkErrors(true),/积分不足.*未确认生成记录/);
 state.notice="请先登录";
 assert.throws(()=>ctx.checkErrors(false),/登录/);
});
test("Local and team Jimeng dispatch reject old content scripts before sending",async()=>{
 const prev=globalThis.chrome, calls=[];
 let protocol=2;
 globalThis.chrome={tabs:{sendMessage:async(_,m)=>{calls.push(m.type);return {provider:"jimeng",protocol,accepted:true}}}};
 try{
   for(const projectId of ["local","team"]){
     const input={projectId,browserProvider:"jimeng"};
     protocol=2;
     await assert.rejects(connectStudio(1,input),/0 积分校验/);
     protocol=3;
     await connectStudio(1,input);
     assert.deepEqual(calls.splice(0),["CHECK_STUDIO","CHECK_STUDIO","EXECUTE_STUDIO"]);
   }
 }finally{globalThis.chrome=prev;}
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
test("Jimeng opens only a matching single result card when the thumbnail is absent",()=>{
 const ctx=adapter(true);
 let clicks=0;
 const button={click(){clicks++},getAttribute(){return null}};
 const row={isConnected:true,textContent:"茶壶摄影",querySelectorAll:s=>s.includes("image-card-container")?[button]:[]};
 const src="https://p3-dreamina-sign.byteimg.com/tos-test/"+"b".repeat(32)+"~large";
 const image={src,naturalWidth:1000,naturalHeight:1000,complete:true};
 const dialog={getClientRects:()=>[1],textContent:"茶壶摄影",querySelectorAll:s=>s.includes("image-player")?[image]:[]};
 const read=ctx.singleJimengPreview;
 read(row,"其他");read({...row,querySelectorAll:()=>[button,button]},"茶壶摄影");
 assert.equal(clicks,0);
 read(row,"茶壶摄影");read(row,"茶壶摄影");assert.equal(clicks,1);
 ctx.document.querySelectorAll=()=>[dialog];
 assert.equal(read(row,"茶壶摄影"),image);
 dialog.textContent="无关";
 assert.equal(read(row,"茶壶摄影"),undefined);
 assert.equal(clicks,1);
});
test("Jimeng maps responsive previews to one identity and ignores missing or foreign images",()=>{
 const {jimengSources}=adapter(true);
 const src="https://p3-dreamina-sign.byteimg.com/tos-cn/"+"a".repeat(32);
 const small={src:src+"~small",naturalWidth:180,naturalHeight:180,complete:true,loading:"lazy"};
 const large={...small,src:src+"~large"};
 assert.deepEqual([...jimengSources([small,large,{...small,complete:false,src:"https://p3-dreamina-sign.byteimg.com/tos-cn/loading"},{...small,src:"https://another.test/img"}])],[large.src]);
 assert.deepEqual([...jimengSources([{...small,complete:false,naturalWidth:0}])],[small.src]);
 assert.equal(small.loading,"eager");
});
test("Jimeng reloads a stalled background workspace only after submission and never while collecting",()=>{
  const url="https://jimeng.jianying.com/ai-tool/generate?workspace=120";
  const tab={url,active:false,status:"complete"};
  const msg={browserProvider:"jimeng",phase:"submitted",prompt:"blue",recordId:"new",submittedAt:1000,baseline:[]};
  assert.equal(jimengRecoveryWorkspace(msg,tab,61000),url);
  assert.equal(jimengRecoveryWorkspace({...msg,recordId:undefined},tab,65000),url);
  for(const change of [{phase:"sending"},{recordId:undefined,initialWorkspace:"120"},{recordId:undefined,baseline:["old"]},{lastFeedRefresh:17000},{feedRefreshCount:3},{collectingOriginals:true},{recoveryWorkspace:url+"9"}])
    assert.equal(jimengRecoveryWorkspace({...msg,...change},tab,65000),undefined);
  assert.equal(jimengRecoveryWorkspace(msg,{...tab,active:true},65000),undefined);
  assert.equal(jimengRecoveryWorkspace(msg,{...tab,url:url.split("?")[0]},65000),undefined);
});
test("Jimeng rebinds only a single exact prompt after its own workspace refresh",()=>{
  const url="https://jimeng.jianying.com/ai-tool/generate?workspace=120";
  const r={dataset:{generatedRecordKey:"live"},textContent:"猫与气球",innerText:"",querySelectorAll:()=>[]};
  const ctx=adapter(true,[r]);ctx.location.href=url;
  const input={prompt:"猫与气球",recordId:"temporary",recoveryWorkspace:url,baseline:[]};
  assert.equal(ctx.recordFor(input).id,"live");
  assert.equal(ctx.recordFor({...input,baseline:["old"]}),undefined);
  assert.equal(ctx.recordFor({...input,recoveryWorkspace:url+"9"}),undefined);
  assert.equal(ctx.recordFor({...input,prompt:"狗"}),undefined);
});
test("Jimeng deduplicates two renderings of one row, including the same image with different signatures",()=>{
 const src="https://p1-dreamina-sign.byteimg.com/tos-test/"+"b".repeat(32);
 const row=(id,suffix)=>({dataset:{generatedRecordKey:id},textContent:"photo",innerText:"",querySelectorAll:()=>[{src:src+"~"+suffix}]});
 const {recordFor}=adapter(true,[row("a","small"),row("a","medium"),row("b","large")]);
 assert.equal(recordFor({baseline:[],prompt:"photo"}).id,"a");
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
 assert.equal(mapped.conversationUrl,"https://jimeng.jianying.com/ai-tool/home?type=image#pixel-flow-create");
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
test("Jimeng never delivers a marked preview when the official file is unavailable",async()=>{
 const {jimengDetail}=adapter(true);
 await assert.rejects(jimengDetail(null,"preview"),/生成图/);
});

test("Gemini launches local and team tasks in inactive tagged tabs and leaves personal tabs alone", async () => {
  const opened = [], removed = [], grouped = [];
  const tabs = {
    create: async options => { opened.push(options); return { id: 100 + opened.length, url: options.url }; },
    remove: async id => removed.push(id),
    update: async (id, opts) => assert.deepEqual(opts, {autoDiscardable:false})
  };
  const registry = new TabRegistry(tabs, {group: async id => grouped.push(id)});
  registry.map("local", 9, undefined, "gemini");
  const url = "https://gemini.google.com/app/abc";
  const first = await registry.launch("local", url, "gemini");
  const second = await registry.launch("team", undefined, "gemini");
  assert.deepEqual(opened, [
    { url: url+"#pixel-flow-gemini", active:false },
    { url: "https://gemini.google.com/app#pixel-flow-gemini", active:false }
  ]);
  assert.equal(first.conversationUrl, url);
  assert.equal(second.conversationUrl, "https://gemini.google.com/app");
  assert.deepEqual(grouped,[101,102]);
  await registry.hibernate("local");
  await registry.close("team");
  assert.deepEqual(removed,[101,102]);
  const source = readFileSync(new URL("../src/background/tab-registry.ts",import.meta.url),"utf8");
  assert.doesNotMatch(source,/windows\.(create|update)|focused:\s*true/);
});

test("Gemini renderer runs only on its tagged hidden app route and stops when shown or switched", async () => {
  const manifest = JSON.parse(readFileSync(new URL("../public/manifest.json", import.meta.url),"utf8"));
  const entry = manifest.content_scripts.find(s => s.js.includes("webTaskRender.js"));
  assert.equal(entry.world, "MAIN");
  assert.equal(entry.run_at, "document_start");
  assert.ok(entry.matches.includes("https://gemini.google.com/app*"));
  const src = readFileSync(new URL("../src/adapters/web-task-render.js",import.meta.url),"utf8");
  const home = "https://gemini.google.com/app", tag = "#pixel-flow-gemini";
  class Native { observe(){} disconnect(){} unobserve(){} }
  function page(url, hidden=true, subframe=false) {
    const location=new URL(url);
    class Doc extends EventTarget { get hidden(){return hidden} get visibilityState(){return hidden?"hidden":"visible"} }
    const document=new Doc(),window=new EventTarget();
    let tick,acks=0,draws=0;
    const raf=()=>1;
    Object.assign(window,{top:subframe?{}:window,IntersectionObserver:Native,requestAnimationFrame:raf,cancelAnimationFrame(){}});
    window.addEventListener("pixel-flow-view-refreshed",()=>acks++);
    vm.runInNewContext(src,{document,window,location,URL,Event,DOMRect:class{},performance,setInterval:fn=>{tick=fn;return 1},clearInterval});
    return {window,document,location,raf,draws:()=>draws,refresh(){window.requestAnimationFrame(()=>draws++);window.dispatchEvent(new Event("pixel-flow-refresh-view"));return acks},tick};
  }
  for (const args of [[home],[home+"/abc"],[home+tag,false],[home+tag,true,true],[home+"s"+tag],["https://example.com/app"+tag]]) {
    const p=page(...args);
    assert.equal(p.tick,undefined);
    assert.equal(p.window.requestAnimationFrame,p.raf);
    assert.equal(p.refresh(),0);
  }
  const p=page(home+tag);
  assert.equal(p.document.hidden,false);
  assert.equal(p.refresh(),1);
  assert.equal(p.draws(),1);
  p.location.href=home+"/abc";
  assert.equal(p.refresh(),2);
  p.location.href=home+"/other";
  assert.equal(p.refresh(),2);
  assert.equal(p.document.hidden,true);
  assert.equal(p.window.requestAnimationFrame,p.raf);
  const continued=page(home+"/abc"+tag);
  continued.document.dispatchEvent(new Event("visibilitychange"));
  assert.equal(continued.refresh(),0);
  assert.equal(continued.window.IntersectionObserver,Native);
  assert.equal(continued.document.visibilityState,"hidden");
});

test("opening a pinned MJ work and closing both tabs keeps its original poll owner",async()=>{
  const f=mjPollingFixture(), {m,scope}=f;
  const live=new Map([[m.tabId,{id:m.tabId,url:"https://www.midjourney.com/imagine",active:false}]]);
  let next=100;
  const tabs={
    async get(id){if(!live.has(id))throw Error("closed");return live.get(id)},
    async create(opts){const tab={id:next++,...opts};live.set(tab.id,tab);return tab},
    async update(id,patch){return Object.assign(await this.get(id),patch)}
  };
  const registry=new TabRegistry(tabs);
  scope.tabRegistry=registry;scope.chrome.tabs=tabs;
  registry.map("k",m.tabId,m.conversationUrl,"midjourney");
  const view=await registry.open("k",m.conversationUrl,"midjourney");
  assert.equal(live.get(view.tabId).url,m.conversationUrl);
  assert.equal(live.get(view.tabId).active,true);
  assert.ok(registry.ownsTab("k",m.tabId));
  assert.equal(registry.taskForTab(view.tabId),undefined);
  live.clear();
  const reopened=await registry.open("k",m.conversationUrl,"midjourney");
  assert.ok(registry.ownsTab("k",m.tabId));
  const images=[0,1,2,3].map(i=>({base64:"img"+i,mimeType:"image/png"}));
  scope.readMjJobPage=async id=>{assert.equal(id,m.recordId);return images};
  f.poll();await f.flush();
  assert.equal(f.results.length,1);
  assert.ok(acceptsMjEvent(m,f.results[0]));
  assert.equal(f.results[0].studioRun,m.studioRun);
  await registry.hibernate("k");
  assert.equal(live.get(reopened.tabId).active,true);
});

test("closed MJ creator reuses one job tab for partial results, with ownership checks and a shared limit",async()=>{
  for(const mode of ["finish","cancel","navigate","limit"]) {
    const f=mjPollingFixture(), {scope,m}=f;
    let pages=0,probes=0,live=m.conversationUrl;
    scope.expectedBrowserConversationMatches=expectedBrowserConversationMatches;
    scope.chrome.tabs.get=async id=>id===88?{id,url:live}:null;
    scope.readMjJobPage=async (record,only,slots,retry)=>{
      pages++;
      assert.equal(record,m.recordId);
      assert.ok(only);
      for(const i of [0,1,2]) slots.set(i,{base64:"img"+i,mimeType:"image/jpeg"});
      return retry(88);
    };
    scope.probeMidjourneyOriginals=async (id,tab,slots)=>{
      probes++;
      assert.equal(tab,88);
      assert.equal(id,job);
      assert.equal(slots.size,3);
      if (mode==="finish") {
        slots.set(3,{base64:"img3",mimeType:"image/jpeg"});
        return [...slots.values()];
      }
    };
    f.poll();await f.flush();
    assert.equal(m.loaded,3);
    await f.advance(2999);assert.equal(probes,0);
    if(mode==="cancel")f.messages.delete("k");
    if(mode==="navigate")live="https://www.midjourney.com/imagine";
    f.poll("ready");await f.advance(16000);
    assert.equal(probes,mode==="finish"?1:mode==="limit"?5:0);
    assert.equal(pages,1);
    assert.equal(f.results.length,mode==="finish"?1:0);
    assert.equal(f.timers.size,0);
  }
});
