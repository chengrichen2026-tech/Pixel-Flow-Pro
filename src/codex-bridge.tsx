import { libraryText, writeLibrary } from "./storage/local-library";
import { storage, storageBackend } from "./storage/bridge-client";
import { asWebProvider } from "./domain/generation-ui";
import { useEffect, useRef } from "react";
import { db } from "./db";
import { useStore } from "./store";
import { upscaleTileState } from "./domain/generation-ui";
import { executeUpscaleCommand, DEFAULT_UPSCALE_OPTIONS } from "./domain/upscale-command";
import { validateCommandBatch } from "./domain/command-batch";
import { cleanupUnusedAssets, inspectAssetStorage } from "./storage/asset-cleanup";
import type { CanvasNode, TaskNode } from "./types";

const BRIDGE_URL="ws://127.0.0.1:43128/canvas";
const LIBRARY_STORAGE_KEY="pixelFlowMvpLibraryV1";
const clientId=()=>{const key="pixel-flow-bridge-client-id";let value=sessionStorage.getItem(key);if(!value){value=crypto.randomUUID();sessionStorage.setItem(key,value)}return value};
const revision=()=>useStore.getState().project?.updatedAt??0;
const stateSnapshot=()=>{const state=useStore.getState(),project=state.project;return{webImgVersion:11,canvasMoveVersion:1,storageBackend,ready:state.ready,revision:revision(),currentProjectId:project?.id,projects:state.projects.map(item=>({id:item.id,name:item.name,updatedAt:item.updatedAt,nodeCount:item.graph.nodes.filter(node=>!("hidden" in node&&node.hidden)).length})),project:project?{...project,graph:{nodes:project.graph.nodes.filter(node=>!("hidden" in node&&node.hidden)),edges:project.graph.edges.filter(edge=>!project.graph.nodes.some(node=>("hidden" in node&&node.hidden)&&(node.id===edge.source||node.id===edge.target)))}}:null,selectedNodeIds:state.selected}};
const blobDataUrl=(blob:Blob)=>new Promise<string>((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(String(reader.result));reader.onerror=()=>reject(reader.error);reader.readAsDataURL(blob)});
type LibraryMedia={id:string;kind:string;name?:string;tags?:string[];[key:string]:unknown};
type LibraryPrompt={id:string;name?:string;content?:string;tags?:string[];exampleAssetId?:string;[key:string]:unknown};
type LocalLibrary={prompts?:LibraryPrompt[];media?:LibraryMedia[];[key:string]:unknown};
const normalizeTags=(tags:unknown)=>[...new Set((Array.isArray(tags)?tags:[]).map(tag=>String(tag||"").trim()).filter(Boolean))];
const versions=new WeakMap<LocalLibrary,string>();
const readLocalLibrary=():LocalLibrary=>{
  const raw=libraryText()||'{"prompts":[],"media":[]}';
  const library=JSON.parse(raw);
  versions.set(library,raw);
  return library;
};
const saveLocalLibrary=(library:LocalLibrary)=>writeLibrary(library,versions.get(library));
const makeId=(prefix:string)=>`${prefix}-${crypto.randomUUID()}`;
const dataUrlBlob=(value:unknown)=>{const match=String(value||"").match(/^data:([^;,]+);base64,([A-Za-z0-9+/=\s]+)$/);if(!match)throw new Error("imageDataUrl must be a base64 data URL.");const binary=atob(match[2].replace(/\s/g,"")),bytes=new Uint8Array(binary.length);for(let index=0;index<binary.length;index+=1)bytes[index]=binary.charCodeAt(index);return new Blob([bytes],{type:match[1]})};
const productSeriesTag=(name:string)=>{const text=name.replace(/^durex-pd-\d+\s*[|｜]\s*/i,"");if(/^001/i.test(text))return"001系列";if(/^超薄/i.test(text))return"超薄系列";if(/^AiR/i.test(text))return"AiR系列";if(/^玻尿酸/.test(text))return"玻尿酸系列";if(/^草莓/.test(text))return"草莓系列";if(/^持久/.test(text))return"持久系列";return""};
const productPackageTag=(name:string)=>/铝箔/.test(name)?"铝箔":/包装盒/.test(name)?"包装盒":"";
const productSnapshot=()=>{const library=readLocalLibrary();return(library.media||[]).filter(item=>item.kind==="product").map(item=>({id:item.id,name:String(item.name||""),tags:normalizeTags(item.tags)}))};
const scopeKind=(scope:string)=>scope==="products"?"product":scope==="references"?"reference":"";
const librarySnapshot=async(scope="all")=>{const library=readLocalLibrary(),prompts=(scope==="all"||scope==="prompts"?(library.prompts||[]):[]).map(item=>({id:item.id,name:String(item.name||""),content:String(item.content||""),tags:normalizeTags(item.tags),exampleAssetId:String(item.exampleAssetId||"")})),media=(library.media||[]).filter(item=>scope==="all"||item.kind===scopeKind(scope)).map(item=>({id:item.id,kind:item.kind,name:String(item.name||""),tags:normalizeTags(item.tags),assetId:String(item.assetId||"")}));const assetIds=[...new Set([...prompts.map(item=>item.exampleAssetId),...media.map(item=>item.assetId)].filter(Boolean))],assets=await db.assets.bulkGet(assetIds);const available=new Set(assets.filter(Boolean).map(asset=>asset!.id));return{scope,prompts,media,missingAssetIds:assetIds.filter(id=>!available.has(id))}};

async function importLibrary(command:Record<string,unknown>){
  const scope=String(command.scope||""),preview=command.preview!==false,mode=command.mode==="replace"?"replace":"merge",items=Array.isArray(command.items)?command.items:[];
  if(!["prompts","products","references"].includes(scope))throw new Error("library.import scope must be prompts, products, or references.");
  const errors:Array<{index:number,error:string}>=[],normalized:Array<Record<string,unknown>>=[];
  items.forEach((raw,index)=>{try{if(!raw||typeof raw!=="object")throw new Error("item must be an object");const item=raw as Record<string,unknown>,name=String(item.name||"").trim();if(!name)throw new Error("name is required");const tags=normalizeTags(item.tags);if(scope==="prompts"){const content=String(item.content||"").trim();if(!content)throw new Error("content is required");normalized.push({name,content,tags,imageDataUrl:item.imageDataUrl})}else{if(!item.imageDataUrl&&!item.assetId)throw new Error("imageDataUrl or assetId is required");normalized.push({name,tags,imageDataUrl:item.imageDataUrl,assetId:item.assetId})}}catch(error){errors.push({index,error:error instanceof Error?error.message:String(error)})}});
  if(errors.length)return{preview,scope,mode,total:items.length,valid:normalized.length,errors};
  const library=readLocalLibrary();library.prompts=library.prompts||[];library.media=library.media||[];
  const existing=scope==="prompts"?library.prompts:library.media.filter(item=>item.kind===scopeKind(scope)),existingNames=new Set(existing.map(item=>String(item.name||""))),created=normalized.filter(item=>!existingNames.has(String(item.name))),updated=normalized.filter(item=>existingNames.has(String(item.name)));
  if(preview)return{preview:true,scope,mode,total:normalized.length,created:created.map(item=>item.name),updated:updated.map(item=>item.name),removed:mode==="replace"?existing.filter(item=>!normalized.some(next=>next.name===item.name)).map(item=>item.name):[]};
  const storeAsset=async(item:Record<string,unknown>,fallback="")=>{if(item.imageDataUrl){const assetId=makeId("asset");await db.assets.put({id:assetId,blob:dataUrlBlob(item.imageDataUrl),group:scope==="products"?"products":"references",createdAt:Date.now()});return assetId}const assetId=String(item.assetId||fallback);if(!assetId)return"";if(!await db.assets.get(assetId))throw new Error(`Asset not found: ${assetId}`);return assetId};
  if(scope==="prompts"){
    const next=mode==="replace"?[]:[...library.prompts];
    for(const item of normalized){const current=next.find(entry=>entry.name===item.name),exampleAssetId=await storeAsset(item,String(current?.exampleAssetId||""));const record={...(current||{}),id:current?.id||makeId("prompt"),name:String(item.name),content:String(item.content),tags:normalizeTags(item.tags),exampleAssetId,updatedAt:Date.now()};if(current)Object.assign(current,record);else next.push(record)}library.prompts=next;
  }else{
    const kind=scopeKind(scope),next=mode==="replace"?library.media.filter(item=>item.kind!==kind):[...library.media];
    for(const item of normalized){const current=next.find(entry=>entry.kind===kind&&entry.name===item.name),assetId=await storeAsset(item,String(current?.assetId||""));const record={...(current||{}),id:current?.id||makeId("media"),kind,name:String(item.name),tags:normalizeTags(item.tags),assetId,createdAt:Number(current?.createdAt)||Date.now()};if(current)Object.assign(current,record);else next.push(record)}library.media=next;
  }
  await saveLocalLibrary(library);return{preview:false,scope,mode,total:normalized.length,created:created.length,updated:updated.length,library:await librarySnapshot(scope)};
}

async function readUpscaleTask(taskId:string){
  const store=useStore.getState(),projectId=store.project?.id;if(!projectId)throw new Error('No Pixel Flow canvas is open');
  await store.refresh(projectId);const project=useStore.getState().project!,task=project.graph.nodes.find((n):n is TaskNode=>n.kind==='task'&&n.id===taskId);
  if(!task?.upscale)throw new Error('Upscale task not found in the current canvas');
  const runs=(await db.runs.where('[projectId+taskId]').equals([projectId,taskId]).toArray()).filter(r=>r.schemaVersion===2).sort((a,b)=>(b.startedAt||0)-(a.startedAt||0));
  const status=runs[0]?.status||task.runtimeStatus||task.status,tiles=task.upscale.plan?.tiles||[];
  const results=project.graph.nodes.filter(n=>n.kind==='result'&&n.taskId===taskId).map(n=>({...n,nodeId:n.id}));
  return {projectId,taskId,status,detail:task.statusDetail,scale:task.upscale.scale,generationMode:task.generationMode,apiImageModel:task.apiImageModel,progress:{completed:tiles.filter(t=>t.resultAssetId).length,total:tiles.length},tiles:tiles.map(t=>({tileId:t.id,status:upscaleTileState(t,project.graph.nodes.find((n):n is TaskNode=>n.kind==='task'&&n.id===t.taskId)),resultAssetId:t.resultAssetId})),targetSize:task.upscale.plan?{width:task.upscale.plan.width*task.upscale.plan.scale,height:task.upscale.plan.height*task.upscale.plan.scale}:undefined,finalResults:status==='completed'?results:[],previousResults:status==='completed'?[]:results,runId:runs[0]?.id};
}
async function executeOne(command:Record<string,unknown>):Promise<Record<string,unknown>>{const store=useStore.getState(),op=String(command.op||"");
  if(op==="canvas.create"){await store.createProject();const created=useStore.getState().project;if(created&&command.name)await useStore.getState().renameProject(String(command.name),created.id);return{projectId:created?.id}}
  if(op==="canvas.open"){await store.openProject(String(command.projectId));return{projectId:String(command.projectId)}}
  if(op==="canvas.delete"){const projectId=String(command.projectId||store.project?.id||"");await store.deleteProject(projectId);return{deletedProjectId:projectId,currentProjectId:useStore.getState().project?.id}}
  if(op==="image.create"){
    const position=(command.position&&typeof command.position==="object"?command.position:{x:420,y:220}) as {x:number,y:number},targetTaskId=String(command.targetTaskId||""),title=String(command.title||"image.png").trim()||"image.png";
    const project=store.project;if(!project)throw new Error("No Pixel Flow canvas is open.");
    if(targetTaskId&&!project.graph.nodes.some(node=>node.id===targetTaskId&&node.kind==="task"))throw new Error("targetTaskId does not identify a task in the current canvas.");
    const before=new Set(project.graph.nodes.filter(node=>node.kind==="image").map(node=>node.id)),assetId=String(command.assetId||"");
    if(command.imageDataUrl){const blob=dataUrlBlob(command.imageDataUrl),file=new File([blob],title,{type:blob.type});await useStore.getState().addImage(file,position,targetTaskId||undefined)}
    else if(assetId){if(!await db.assets.get(assetId))throw new Error(`Asset not found: ${assetId}`);await useStore.getState().addExistingAsset(assetId,title,position,targetTaskId||undefined)}
    else throw new Error("image.create requires imageDataUrl or assetId.");
    const node=useStore.getState().project?.graph.nodes.find(candidate=>candidate.kind==="image"&&!before.has(candidate.id));if(!node||node.kind!=="image")throw new Error("Pixel Flow did not create an image node.");
    return{nodeId:node.id,assetId:node.assetId,title:node.title,targetTaskId:targetTaskId||undefined}
  }
  if(op==="image.upscale")return executeUpscaleCommand(command,{
    resolveSource:async c=>{
      if(c.sourceNodeId){const node=useStore.getState().project?.graph.nodes.find(n=>n.id===c.sourceNodeId);if(!node||!['image','result'].includes(node.kind))throw new Error('sourceNodeId must identify one image/result in the current canvas');return node.id;}
      const imported=await executeOne({op:'image.create',imageDataUrl:c.imageDataUrl,assetId:c.assetId,title:c.title});return String(imported.nodeId);
    },
    create:async(source,config)=>{await useStore.getState().addUpscaleTask((command.position||{x:620,y:220}) as {x:number,y:number},[source]);const taskId=useStore.getState().selected[0];await useStore.getState().updateNode(taskId,{upscale:{scale:config.scale},generationMode:config.generationMode,teamImageModel:config.teamImageModel,apiImageModel:config.apiImageModel} as Partial<TaskNode>);return taskId;},
    run:async taskId=>{await useStore.getState().runTask(taskId)},read:async taskId=>readUpscaleTask(taskId)
  });
  if(op==="task.create"){const webProvider=command.generationMode==="team_web"?asWebProvider(command.webProvider):undefined;const position=(command.position&&typeof command.position==="object"?command.position:{x:620,y:220}) as {x:number,y:number};await store.addTask(position,Array.isArray(command.sourceNodeIds)?command.sourceNodeIds.map(String):[]);const taskId=useStore.getState().selected[0];const generationMode=command.generationMode==="jimeng"||command.generationMode==="midjourney"?command.generationMode:command.generationMode==="browser"?"browser":command.generationMode==="gemini"?"gemini":command.generationMode==="team"?"team":command.generationMode==="team_web"?"team_web":"api";const teamImageModel=command.teamImageModel==="sunburst"?"sunburst":"flare";const apiImageModel=command.apiImageModel==="gpt-image-2.5-sunburst"?"gpt-image-2.5-sunburst":command.apiImageModel==="gpt-image-2.5-flare"?"gpt-image-2.5-flare":"gpt-image-2";await useStore.getState().updateNode(taskId,{prompt:String(command.prompt||""),generationMode,webProvider,teamImageModel,apiImageModel,aspectRatio:String(command.aspectRatio||"auto")} as Partial<TaskNode>);return{taskId}}
  if(op==="upscale.regenerateTile"){await store.regenerateUpscaleTile(String(command.taskId),String(command.tileId));return{taskId:command.taskId,tileId:command.tileId}}
  if(op==="upscale.capabilities"){return await chrome.runtime.sendMessage({type:"GET_API_CAPABILITIES"})}
  if(op==="upscale.inspect"){
    const task=store.project?.graph.nodes.find((n):n is TaskNode=>n.id===command.taskId&&n.kind==='task');
    if(!task?.upscale)throw new Error('Upscale task not found');
    const ids=task.upscale.plan?.tiles.map(t=>t.taskId)||[];
    return {taskId:task.id,upscale:task.upscale,children:store.project!.graph.nodes.filter(n=>ids.includes(n.id)).map(n=>({...n})),inputAssetIds:store.project!.graph.nodes.filter(n=>n.kind==='image'&&store.project!.graph.edges.some(e=>ids.includes(e.target)&&e.source===n.id)).map(n=>n.kind==='image'?n.assetId:'')};
  }
  if(op==="upscale.create"){
    const scale=Number(command.scale??2);if(![2,4,8].includes(scale))throw new Error('scale must be 2, 4, or 8');
    await store.addUpscaleTask((command.position||{x:620,y:220}) as {x:number,y:number},Array.isArray(command.sourceNodeIds)?command.sourceNodeIds.map(String):[]);
    const taskId=useStore.getState().selected[0];
    const generationMode=command.generationMode==='browser'?'browser':command.generationMode==='gemini'?'gemini':command.generationMode==='team'?'team':command.generationMode==='team_web'?'team_web':DEFAULT_UPSCALE_OPTIONS.generationMode;
    await useStore.getState().updateNode(taskId,{upscale:{scale:scale as 2|4|8},generationMode,teamImageModel:command.teamImageModel==='flare'?'flare':'sunburst',apiImageModel:command.apiImageModel==='gpt-image-2'?'gpt-image-2':command.apiImageModel==='gpt-image-2.5-flare'?'gpt-image-2.5-flare':DEFAULT_UPSCALE_OPTIONS.apiImageModel} as Partial<TaskNode>);return{taskId};
  }
  if(op==="task.cancel"){await store.cancelTask(String(command.taskId));return{taskId:String(command.taskId),canceled:true}}
  if(op==="task.run"){await store.runTask(String(command.taskId));const task=useStore.getState().project?.graph.nodes.find((node):node is TaskNode=>node.id===command.taskId&&node.kind==="task");return{taskId:String(command.taskId),status:task?.status}}
  if(op==="task.recoverTeamResult"){const projectId=String(command.projectId||store.project?.id||""),taskId=String(command.taskId||""),jobId=String(command.jobId||"");if(!projectId||!taskId||!jobId)throw new Error("projectId, taskId, and jobId are required");const result=await chrome.runtime.sendMessage({type:"RECOVER_TEAM_RESULT",projectId,taskId,jobId});if(!result?.accepted)throw new Error(String(result?.error||"恢复团队生图结果失败"));await useStore.getState().openProject(projectId);return result}
  if(op==="task.duplicate"){await store.duplicateTask(String(command.taskId));return{taskId:useStore.getState().selected[0]}}
  if(op==="task.delete"||op==="node.delete"){store.setSelected([String(command.taskId||command.nodeId)]);await useStore.getState().deleteSelected();return{deletedId:String(command.taskId||command.nodeId)}}
  if(op==="storage.localStatus")return storage("status");
  if(op==="storage.audit")return storage("audit");
  if(op==="storage.backups")return {backups:await storage("backups")};
  if(op==="storage.backup")return storage("backup");
  if(op==="storage.inspect")return{report:await inspectAssetStorage()}
  if(op==="storage.cleanup")return cleanupUnusedAssets()
  if(op==="asset.deleteIfUnused"){
    const requested=[...new Set((Array.isArray(command.assetIds)?command.assetIds:[]).map(String).filter(Boolean))];if(!requested.length)throw new Error("assetIds is required");
    const referenced=new Set<string>();for(const project of await db.projects.toArray())for(const node of project.graph.nodes){if(node.kind==="image"||node.kind==="result")referenced.add(node.assetId);if(node.kind==="image_container")for(const item of node.items)referenced.add(item.assetId);if(node.kind==="task"&&node.upscale){if(node.upscale.sourceAssetId)referenced.add(node.upscale.sourceAssetId);for(const tile of node.upscale.plan?.tiles||[]){if(tile.resultAssetId)referenced.add(tile.resultAssetId);if(tile.previousResultAssetId)referenced.add(tile.previousResultAssetId)}}}
    const library=readLocalLibrary();for(const prompt of library.prompts||[])if(prompt.exampleAssetId)referenced.add(String(prompt.exampleAssetId));for(const media of library.media||[])if(media.assetId)referenced.add(String(media.assetId));
    const existing=await db.assets.bulkGet(requested),deletable=requested.filter((assetId,index)=>existing[index]&&!referenced.has(assetId)),retained=requested.filter(assetId=>referenced.has(assetId)),missing=requested.filter((_,index)=>!existing[index]);await db.assets.bulkDelete(deletable);return{requestedAssetIds:requested,deletedAssetIds:deletable,retainedReferencedAssetIds:retained,missingAssetIds:missing}
  }
  if(op==="task.recoverJimeng"||op==="task.checkJimengOriginal")return chrome.runtime.sendMessage({type:"RECOVER_JIMENG_FILE",projectId:store.project?.id,taskId:String(command.taskId),workspace:String(command.workspace),recordId:String(command.recordId||""),assetKey:command.assetKey,checkOnly:op==="task.checkJimengOriginal"});
  if(op==="task.recoverMidjourney"){
    const result=await chrome.runtime.sendMessage({type:"RECOVER_MJ_IMAGES",projectId:store.project?.id,taskId:String(command.taskId)});
    if(!result?.accepted)throw new Error(result?.error||"无法恢复 Midjourney 图片");
    return result;
  }
  if(op==="webimg.refresh") {
    const taskId = String(command.taskId || "");
    if (!taskId || !store.project) throw new Error("webimg.refresh 需要当前画布的 taskId");
    return chrome.runtime.sendMessage({type:"REFRESH_GEMINI_VIEW", projectId:store.project.id, taskId});
  }
  if(op==="webimg.status")return chrome.runtime.sendMessage({type:"WEB_IMG_STATUS"})
  if(op==="run.list"){const projectId=String(command.projectId||store.project?.id||""),taskId=String(command.taskId||"");const runs=(await db.runs.toArray()).filter(run=>run.projectId===projectId&&(!taskId||run.taskId===taskId)&&run.schemaVersion===2).sort((left,right)=>(left.startedAt||0)-(right.startedAt||0));return{projectId,taskId:taskId||undefined,runs}}
  if(op==="run.delete"){const requested=[...new Set((Array.isArray(command.runIds)?command.runIds:[]).map(String).filter(Boolean))];if(!requested.length)throw new Error("runIds is required");const existing=await db.runs.bulkGet(requested),deletable=requested.filter((_,index)=>existing[index]?.schemaVersion===2),missing=requested.filter((_,index)=>!existing[index]);await db.runs.bulkDelete(deletable);return{requestedRunIds:requested,deletedRunIds:deletable,missingRunIds:missing}}
  if(op==="node.move"){await store.moveNode(String(command.nodeId),command.position as {x:number,y:number});return{nodeId:String(command.nodeId)}}
  if(op==="history.undo"){await store.restoreDeleted();return{undone:true}}
  if(op==="library.import")return importLibrary(command)
  if(op==="library.autoTagProducts"){const library=readLocalLibrary(),products=(library.media||[]).filter(item=>item.kind==="product"),preview=Boolean(command.preview),changes=[] as Array<Record<string,unknown>>;for(const item of products){const name=String(item.name||""),series=productSeriesTag(name),packaging=productPackageTag(name),before=normalizeTags(item.tags),managed=before.filter(tag=>!tag.endsWith("系列")&&tag!=="包装盒"&&tag!=="铝箔"),after=normalizeTags([...managed,...(series?[series]:[]),...(packaging?[packaging]:[])]);if(JSON.stringify(before)!==JSON.stringify(after))changes.push({id:item.id,name,before,after});if(!preview)item.tags=after}if(!preview)await saveLocalLibrary(library);return{preview,total:products.length,changed:changes.length,unchanged:products.length-changes.length,unmatchedSeries:products.filter(item=>!productSeriesTag(String(item.name||""))).map(item=>({id:item.id,name:item.name})),unmatchedPackaging:products.filter(item=>!productPackageTag(String(item.name||""))).map(item=>({id:item.id,name:item.name})),changes}}
  throw new Error(`Unsupported Pixel Flow command: ${op}`);
}
async function handle(action:string,payload:Record<string,unknown>){if(action==="getUpscaleTask")return readUpscaleTask(String(payload.taskId||""));if(action==="getState")return stateSnapshot();if(action==="getStorage")return{report:await inspectAssetStorage()};if(action==="getProducts")return{products:productSnapshot()};if(action==="getLibrary")return librarySnapshot(String(payload.scope||"all"));if(action==="getImage"){const project=useStore.getState().project,node=project?.graph.nodes.find(candidate=>candidate.id===payload.nodeId) as CanvasNode|undefined;if(!node||!(node.kind==="image"||node.kind==="result"))throw new Error("Image/result node was not found in the current canvas.");const asset=await db.assets.get(node.assetId);if(!asset)throw new Error("The image asset is missing.");return{nodeId:node.id,title:node.kind==="image"?node.title:(node.title||"生成结果"),dataUrl:await blobDataUrl(asset.blob)}}if(action==="execute"){const commands=validateCommandBatch(payload.commands),results=[];for(const command of commands)results.push(await executeOne(command));return{results,state:stateSnapshot()}}throw new Error(`Unsupported bridge action: ${action}`)}

export function PixelFlowCodexBridge(){const socket=useRef<WebSocket|null>(null);useEffect(()=>{let stopped=false,timer=0;const sendStatus=()=>{const ws=socket.current,state=useStore.getState();if(ws?.readyState===WebSocket.OPEN)ws.send(JSON.stringify({type:"status",projectId:state.project?.id,revision:state.project?.updatedAt??0}))};const connect=()=>{if(stopped)return;const ws=new WebSocket(BRIDGE_URL);socket.current=ws;ws.onopen=()=>ws.send(JSON.stringify({type:"hello",clientId:clientId(),projectId:useStore.getState().project?.id,title:document.title,revision:revision()}));ws.onmessage=async event=>{let message;try{message=JSON.parse(String(event.data))}catch{return}if(message.type!=="task")return;try{const result=await handle(String(message.action),message.payload||{});ws.send(JSON.stringify({type:"result",requestId:message.requestId,result,revision:revision()}))}catch(error){ws.send(JSON.stringify({type:"result",requestId:message.requestId,error:error instanceof Error?error.message:String(error),revision:revision()}))}};ws.onclose=()=>{if(!stopped)timer=window.setTimeout(connect,1500)}};connect();const heartbeat=window.setInterval(sendStatus,10_000);const unsubscribe=useStore.subscribe(sendStatus);return()=>{stopped=true;window.clearTimeout(timer);window.clearInterval(heartbeat);unsubscribe();socket.current?.close()}},[]);return null}
