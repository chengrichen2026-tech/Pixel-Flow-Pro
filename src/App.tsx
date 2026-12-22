import { saveSetting } from "./storage/disk-database";
import { storageBackend } from "./storage/bridge-client";
import type { WebProvider } from "./types";
import { lazy, Suspense, useEffect, useMemo, useRef, useState, type DragEvent } from "react";
import { Background, Handle, NodeResizer, Position, ReactFlow, SelectionMode, useNodes, useNodesInitialized, useNodesState, useReactFlow, useStore as useFlowStore, useUpdateNodeInternals, type Connection, type Node, type ReactFlowInstance } from "@xyflow/react";
import { ArrowsLeftRight, CaretDown, FrameCorners, LinkSimpleHorizontal } from "@phosphor-icons/react";
import { PixelFlowMark, PixelIcon, type PixelIconName } from "./icons";
import { useStore } from "./store";
import { apiBackgroundSupports, clearApiKey, readApiKey, readApiKeyConfiguration, saveApiKey } from "./api-settings";
import { clearTeamGateway, hasTeamGateway, readTeamGateway, readTeamWebAvailability, saveTeamGateway } from "./team-settings";
import { clearTeamWebWorker, pairTeamWebWorker, readTeamWebWorker, setTeamWebWorkerEnabled } from "./team-web-worker-settings";
import { TEAM_TASKBOX_BASE_URL } from "./team-taskbox-config";
import { readLibraryDrag } from "./library";
import { taskRatioOptions, generationModeForProvider, generationProvider, gptWebLocation, webLabels, webProviders, webProviderFor, isActiveTaskRun, normalizeTaskGenerationMode, taskRunStatus, taskStatusLabel, taskCardDetail, taskDetailTone, upscaleTileState, type GenerationProvider, type GptWebLocation } from "./domain/generation-ui";
import type { LibraryTab } from "./AssetLibrary";
import type { ApiImageModel, CanvasEdge, CanvasNode, GenerationMode, Project, TaskNode, TeamImageModel } from "./types";
import { UpscaleTile } from "./UpscaleTile";
import SettingsDialog from "./SettingsDialog";
import StorageManager from "./StorageManager";
import { canvasFitOptions, CANVAS_MAX_ZOOM, CANVAS_MIN_ZOOM } from "./canvas-viewport";
import { CanvasZoom } from "./CanvasZoom";
import { finishedPositions } from "./domain/canvas-move";
import { reconcileCanvasNodes } from "./canvas-nodes";
import "./generation-ui.css";

const apiModels:[ApiImageModel,string][]=[["gpt-image-2","GPT Image 2"],["gpt-image-2.5-sunburst","Sunburst 2.5"],["gpt-image-2.5-flare","Flare 2.5"]];
const apiModelTaskLabel=(model:ApiImageModel)=>model==='gpt-image-2.5-sunburst'?'Sunburst':model==='gpt-image-2.5-flare'?'Flare':'GPT 2';
const modeLocked=(status:TaskNode['status'])=>['queued','waiting_page','uploading','sending','generating','manual_action'].includes(status);

type TaskInputPreview = { key: string; url: string; title: string; container: boolean };

function taskInputPreviews(project: Project, task: TaskNode, assets: Record<string,string>): TaskInputPreview[] {
  const incoming = project.graph.edges.filter(edge=>edge.target===task.id&&edge.kind!=='output');
  const byId = new Map(incoming.map(edge=>[edge.id,edge]));
  const ordered = [...task.inputEdgeOrder.map(edgeId=>byId.get(edgeId)).filter((edge):edge is CanvasEdge=>Boolean(edge)),...incoming.filter(edge=>!task.inputEdgeOrder.includes(edge.id))];
  const resolved=ordered.map(edge=>({edge,source:project.graph.nodes.find(node=>node.id===edge.source)}));
  const standaloneFirst=[...resolved.filter(({source})=>source?.kind!=='image_container'),...resolved.filter(({source})=>source?.kind==='image_container')];
  return standaloneFirst.flatMap<TaskInputPreview>(({edge,source})=>{
    if(source?.kind==='image'||source?.kind==='result')return assets[source.assetId]?[{key:`${edge.id}:${source.id}`,url:assets[source.assetId],title:source.kind==='result'?(source.title||'生成结果'):source.title,container:false}]:[];
    if(source?.kind==='image_container')return source.items.flatMap(item=>assets[item.assetId]?[{key:`${edge.id}:${item.id}`,url:assets[item.assetId],title:item.title,container:true}]:[]);
    return [];
  });
}

function TaskPrompt({node}:{node:TaskNode}){const s=useStore();const input=useRef<HTMLTextAreaElement>(null);const timer=useRef<number|undefined>(undefined);const composing=useRef(false);const latest=useRef(node.prompt);const [value,setValue]=useState(node.prompt);const selected=s.selected.includes(node.id);const commit=(next=latest.current)=>{window.clearTimeout(timer.current);if(next!==node.prompt)void s.updateNode(node.id,{prompt:next} as Partial<TaskNode>)};useEffect(()=>{if(document.activeElement!==input.current){latest.current=node.prompt;setValue(node.prompt)}},[node.id,node.prompt]);useEffect(()=>()=>window.clearTimeout(timer.current),[]);return <textarea ref={input} className="task-prompt nodrag nopan" aria-label="提示词" value={value} placeholder="在这里描述你想生成的内容" onPointerDown={event=>event.stopPropagation()} onFocus={()=>{if(!selected)s.setSelected([node.id])}} onChange={event=>{const next=event.target.value;latest.current=next;setValue(next);if(!(event.nativeEvent as InputEvent).isComposing&&!composing.current){window.clearTimeout(timer.current);timer.current=window.setTimeout(()=>commit(next),250)}}} onCompositionStart={()=>{composing.current=true;window.clearTimeout(timer.current)}} onCompositionEnd={event=>{composing.current=false;const next=event.currentTarget.value;latest.current=next;setValue(next);commit(next)}} onBlur={()=>commit()}/>}

function TaskCard({data}:{data:{node:TaskNode,projectId:string,inputImages:TaskInputPreview[]}}){
  const s=useStore(),n=data.node,inputs=data.inputImages.length;
  const persistedMode:GenerationMode=n.generationMode??'browser';
  const mode=normalizeTaskGenerationMode(persistedMode,Boolean(n.upscale));
  const platform=n.upscale?'chatgpt':webProviderFor(mode,n.webProvider);
  const provider=generationProvider(mode),webLocation=gptWebLocation(mode);
  const teamImageModel:TeamImageModel=n.teamImageModel==='sunburst'?'sunburst':n.teamImageModel==='flare'?'flare':inputs>0?'sunburst':'flare';
  const apiImageModel:ApiImageModel=n.apiImageModel==='gpt-image-2.5-sunburst'?'gpt-image-2.5-sunburst':n.apiImageModel==='gpt-image-2.5-flare'?'gpt-image-2.5-flare':'gpt-image-2';
  const runStatus=taskRunStatus(n),active=isActiveTaskRun(n),statusText=taskStatusLabel(n);
  const [configurationError,setConfigurationError]=useState('');
  const detail=configurationError||taskCardDetail(n);
  const pendingSettingsSave=useRef<Promise<void>>(Promise.resolve());
  const batch=n.batchItems,completed=batch?.filter(item=>item.status==='completed').length??0,failed=batch?.filter(item=>item.status==='failed'||item.status==='manual_action').length??0;
  const trackSave=async(saving:Promise<void>)=>{pendingSettingsSave.current=saving;await saving;if(pendingSettingsSave.current===saving)pendingSettingsSave.current=Promise.resolve()};
  const changeMode=async(next:GenerationMode,webProvider?:WebProvider)=>{
    if(modeLocked(n.status))return;
    setConfigurationError('');
    await trackSave(s.updateNode(n.id,{generationMode:next,teamImageModel:next==='team'?(n.teamImageModel??'flare'):n.teamImageModel,webProvider:next==='team_web'?webProvider:undefined,apiJobId:undefined,statusDetail:undefined,conversationUrl:undefined,recoverableResult:false} as Partial<TaskNode>))
  };
  const changeProvider=(next:GenerationProvider)=>next===provider?undefined:changeMode(generationModeForProvider(next));
  const changeWebLocation=(next:GptWebLocation,chosen:WebProvider=platform)=>changeMode(generationModeForProvider('gpt_web',next,chosen),chosen);
  const changeTeamImageModel=async(next:TeamImageModel)=>{if(modeLocked(n.status)||next===teamImageModel)return;await trackSave(s.updateNode(n.id,{teamImageModel:next,apiJobId:undefined,statusDetail:undefined} as Partial<TaskNode>))};
  const changeApiImageModel=async(next:ApiImageModel)=>{if(modeLocked(n.status)||next===apiImageModel)return;setConfigurationError('');await trackSave(s.updateNode(n.id,{apiImageModel:next,apiJobId:undefined,statusDetail:undefined} as Partial<TaskNode>))};
  const run=async()=>{setConfigurationError('');await pendingSettingsSave.current;let currentTask=useStore.getState().project?.graph.nodes.find((node):node is TaskNode=>node.id===n.id&&node.kind==='task');if(currentTask?.upscale&&['gemini','jimeng','midjourney'].includes(currentTask.generationMode??'')){await useStore.getState().updateNode(n.id,{generationMode:'browser',conversationUrl:undefined,apiJobId:undefined,statusDetail:undefined} as Partial<TaskNode>);currentTask=useStore.getState().project?.graph.nodes.find((node):node is TaskNode=>node.id===n.id&&node.kind==='task')}const currentMode:GenerationMode=currentTask?.generationMode??'browser';const currentApiModel:ApiImageModel=currentTask?.apiImageModel==='gpt-image-2.5-sunburst'?'gpt-image-2.5-sunburst':currentTask?.apiImageModel==='gpt-image-2.5-flare'?'gpt-image-2.5-flare':'gpt-image-2';if(currentMode==='api'&&!await apiBackgroundSupports(currentApiModel)){setConfigurationError('扩展后台仍是旧版本，请在 chrome://extensions 重新加载 Pixel Flow 后再运行');return}if(currentMode==='api'&&!await readApiKey(currentApiModel)){window.dispatchEvent(new Event('pixel-flow:open-api-settings'));return}if((currentMode==='team'||currentMode==='team_web')&&!await hasTeamGateway()){window.dispatchEvent(new Event('pixel-flow:open-api-settings'));return}await useStore.getState().runTask(n.id)};
  const [recovering,setRecovering]=useState(false);
  const recoverImage=async()=>{
    setRecovering(true);
    try{
      const reply=await chrome.runtime.sendMessage({type:"RECOVER_MJ_IMAGES",projectId:data.projectId,taskId:n.id});
      if(!reply?.accepted)throw new Error(reply?.error||"未取得图片");
      setConfigurationError('');
    }catch(error){setConfigurationError(String(error))}finally{setRecovering(false)}
  };
  const runLabel=runStatus==='failed'||runStatus==='canceled'?'重试':runStatus==='completed'?(n.upscale?'再次放大':'再次运行'):(n.upscale?'开始放大':'运行任务');
  return <article className={`task-card status-${runStatus??'idle'}`} data-task-type={n.upscale?"upscale":"generation"} data-generation-mode={mode} data-team-image-model={mode==='team'?teamImageModel:undefined} data-api-image-model={mode==='api'?apiImageModel:undefined} onPointerDownCapture={event=>{if(!(event.target instanceof Element&&event.target.closest('.task-prompt'))&&!s.selected.includes(n.id))s.setSelected([n.id])}}>
    <Handle type="target" position={Position.Left} className="node-handle"/>
    <header className="task-card__header">
      <PixelIcon name={n.upscale?'upscale':'task'}/>
      <strong title={n.name}>{n.name}</strong>
      {!n.upscale&&<small>上下文 {n.runCount??0} 轮</small>}
      <label className="task-format nodrag nopan" title={n.upscale?'放大倍数':'图像比例'}>
        <FrameCorners aria-hidden="true"/>
        {n.upscale?
          <select aria-label="放大倍数" value={n.upscale.scale} disabled={active}
            onChange={e=>void s.updateNode(n.id,{upscale:{...n.upscale!,scale:Number(e.target.value) as 2|4|8}} as Partial<TaskNode>)}>
            {[2,4,8].map(scale=><option key={scale} value={scale}>放大 {scale}×</option>)}
          </select>:
          <select aria-label="图像比例" value={n.aspectRatio??'auto'} disabled={active}
            onChange={e=>void trackSave(s.updateNode(n.id,{aspectRatio:e.target.value} as Partial<TaskNode>))}>
            {taskRatioOptions(n.aspectRatio).map(ratio=>
              <option key={ratio} value={ratio}>{ratio==='auto'?'智能':ratio}</option>)}
          </select>}
        <CaretDown aria-hidden="true"/>
      </label>
    </header>
    <div className="task-composer">
      {inputs>0&&<div className="task-input-thumbnails" role="group" aria-label="已连接图片">
        {data.inputImages.map((item,index)=><figure key={item.key} data-container-input={item.container?'true':undefined}>
          <img src={item.url} title={`图${index+1} · ${item.title}`} alt={`图${index+1}`}/>
          <figcaption>图{index+1}</figcaption>
        </figure>)}
      </div>}
      {!n.upscale&&<TaskPrompt node={n}/>}
      {!inputs&&<div className="task-inputs task-card__inputs">
        <LinkSimpleHorizontal size={16} aria-hidden="true"/>
        {n.upscale?'连接一张需要放大的图片':'可连接图片或文字节点'}
      </div>}
    </div>
    <div className="task-options nodrag nopan">
      <label className="generation-mode" title="生图模式">
        <select aria-label="生图模式" value={provider} disabled={active} onChange={e=>void changeProvider(e.target.value as GenerationProvider)}>
          <option value="gpt_web">Web-img</option>
          <option value="team_cloud">Team Cloud</option>
          <option value="api">API</option>
        </select>
        <CaretDown aria-hidden="true"/>
      </label>
      {provider==='gpt_web'&&<div className="task-option-picker" role="group" aria-label="Web-img 执行方式">
        <div className="task-segmented-toggle">
          {webProviders.filter(value=>!n.upscale||value==='chatgpt').map(value=>
            <button key={value} type="button" className={platform===value?'is-active':''} aria-pressed={platform===value}
              disabled={active} title={value==='jimeng'?'即梦 · 仅限 0 积分畅用':webLabels[value]}
              onClick={()=>{if(value!==platform)void changeWebLocation(webLocation,value)}}>{webLabels[value]}</button>)}
        </div>
      </div>}
      {provider==='team_cloud'&&<div className="task-option-picker" role="group" aria-label="Team Cloud 模型">
        <div className="task-segmented-toggle is-model">
          {(['flare','sunburst'] as TeamImageModel[]).map(value=>
            <button key={value} type="button" className={teamImageModel===value?'is-active':''} aria-pressed={teamImageModel===value}
              disabled={active} onClick={()=>void changeTeamImageModel(value)}>{value==='flare'?'Flare':'Sunburst'}</button>)}
        </div>
      </div>}
      {provider==='api'&&<div className="task-option-picker" role="group" aria-label="API 模型">
        <div className="task-segmented-toggle is-model">
          {apiModels.map(([value,label])=>
            <button key={value} type="button" className={apiImageModel===value?'is-active':''} aria-pressed={apiImageModel===value}
              disabled={active} title={label} onClick={()=>void changeApiImageModel(value)}>{apiModelTaskLabel(value)}</button>)}
        </div>
      </div>}
    </div>
    {batch&&<small className="task-batch-summary">批量执行：{completed}/{batch.length} 完成{failed?` · ${failed} 项失败`:''}</small>}
    {failed>0&&<ul className="task-batch-errors nowheel nodrag">
      {batch?.filter(item=>item.status==='failed'||item.status==='manual_action').map(item=>
        <li key={item.id}>{item.title}：{item.detail||'未返回具体原因'}</li>)}
    </ul>}
    {n.upscale?.plan&&<div className="upscale-tiles nodrag nopan">{n.upscale.plan.tiles.map(tile=>{
      const child=s.project?.graph.nodes.find((node):node is TaskNode=>node.kind==='task'&&node.id===tile.taskId);
      const input=s.project?.graph.edges.find(e=>e.target===tile.taskId&&e.kind!=='output');const source=s.project?.graph.nodes.find(node=>node.id===input?.source);
      const assetId=tile.resultAssetId||tile.previousResultAssetId||(source&&'assetId' in source?source.assetId:undefined),url=assetId?s.assets[assetId]:undefined;
      const state=upscaleTileState(tile,child);
      const regenerate=async()=>{if(active)return;setConfigurationError('');try{await pendingSettingsSave.current;await s.regenerateUpscaleTile(n.id,tile.id)}catch(error){setConfigurationError(error instanceof Error?error.message:String(error))}};
      return <UpscaleTile key={tile.id} id={tile.id} state={state} url={url} disabled={active} onRegenerate={regenerate}/>;

    })}</div>}
    {detail&&<p className={`status-detail ${taskDetailTone(n,configurationError)}`} role="status">{detail}</p>}
    <footer className="task-card__toolbar nodrag nopan">
      <div className="task-tools">
        <button title="复制任务" aria-label="复制任务" onClick={()=>s.duplicateTask(n.id)}><PixelIcon name="copy" weight="regular"/></button>
        {(provider==='gpt_web'&&webLocation==='local')&&!n.upscale&&<button title="打开真实对话" aria-label="打开真实对话" onClick={()=>s.openTask(n.id)}><PixelIcon name="open" weight="regular"/></button>}
        <button title="删除任务" aria-label="删除任务" onClick={()=>{s.setSelected([n.id]);void s.deleteSelected()}}><PixelIcon name="trash" weight="regular"/></button>
      </div>
      <div className="task-actions">
        {provider==='gpt_web'&&<button className="web-location" type="button" role="switch" aria-label="团队执行" aria-checked={webLocation==='team'}
          disabled={active} title={webLocation==='team'?'切换至本地执行':'切换至团队执行'}
          onClick={()=>void changeWebLocation(webLocation==='team'?'local':'team')}>
          {webLocation==='team'?'团队':'本地'}<ArrowsLeftRight aria-hidden="true"/>
        </button>}
        {failed>0&&<button className="retry-failed" onClick={()=>void s.retryFailedBatch(n.id)}>只重试失败项</button>}
        {active&&<button className="cancel-task" onClick={()=>void s.cancelTask(n.id)}>取消</button>}
        {mode==='midjourney'&&(runStatus==='failed'||runStatus==='canceled')&&n.conversationUrl?.startsWith("https://www.midjourney.com/jobs/")&&
          <button type="button" disabled={recovering} className="recover-task" title="仅重新下载已有四张图片，不会重新生成" onClick={()=>void recoverImage()}>{recovering?'下载中':'恢复图片'}</button>}
        {!active&&n.recoverableResult&&(mode==='team'||mode==='team_web')&&<button className="recover-task" onClick={()=>void s.recoverTask(n.id)}>恢复结果</button>}
        <button className="run run-button" aria-live="polite" disabled={active||recovering} onClick={()=>void run()}>
          {!active&&<PixelIcon name="play" weight="fill"/>}{active?statusText:runLabel}
        </button>
      </div>
    </footer>
    <Handle type="source" position={Position.Right} className="node-handle"/>
  </article>
}
function MediaCard({data,selected}:{data:{node:Extract<CanvasNode,{kind:'image'|'result'}>,url?:string},selected?:boolean}){const s=useStore();const node=data.node;const sized=Boolean(node.width&&node.height);const resultIndex=node.kind==='result'?(s.project?.graph.nodes.filter(candidate=>candidate.kind==='result'&&candidate.taskId===node.taskId).findIndex(candidate=>candidate.id===node.id)??-1):-1;const libraryName=node.kind==='result'?`生成结果${Math.max(0,resultIndex)+1}`:node.title;const download=()=>{if(!data.url)return;const filename=`${(libraryName||'画布图片').replace(/[\\/:*?"<>|]/g,'-')}.png`;void chrome.downloads.download({url:data.url,filename,saveAs:false})};return <div className={`media-node ${node.kind==='result'?'result-node':''}`}><NodeResizer isVisible={selected} keepAspectRatio minWidth={80} minHeight={80} handleClassName="media-resize-handle" lineClassName="media-resize-line" onResizeEnd={(_,params)=>void s.updateNode(node.id,{width:params.width,height:params.height} as Partial<CanvasNode>)}/>{node.kind==='result'&&<Handle type="target" position={Position.Left} className="node-handle"/>}<Handle type="source" position={Position.Right} className="node-handle"/><label className="media-node__label">{libraryName}</label>{data.url&&<button className="result-download nodrag" title="下载图片" aria-label="下载图片" onMouseDown={event=>event.stopPropagation()} onClick={event=>{event.stopPropagation();download()}}><PixelIcon name="download"/></button>}<div className="media-node__preview">{data.url?<img src={data.url} loading="lazy" decoding="async" draggable={false} data-canvas-library-asset-id={node.assetId} data-canvas-library-name={libraryName} onLoad={event=>{if(sized)return;const image=event.currentTarget,ratio=image.naturalWidth/image.naturalHeight;const width=ratio>=1?320:320*ratio,height=ratio>=1?320/ratio:320;void s.updateNode(node.id,{width:Number(width.toFixed(2)),height:Number(height.toFixed(2))} as Partial<CanvasNode>)}}/>:<span>图片载入中</span>}</div></div>}
function ImageContainerCard({data}:{data:{node:Extract<CanvasNode,{kind:'image_container'}>,assets:Record<string,string>}}){const s=useStore();const node=data.node;const [selectedItemId,setSelectedItemId]=useState<string|null>(null);useEffect(()=>{if(selectedItemId&&!node.items.some(item=>item.id===selectedItemId))setSelectedItemId(null)},[node.items,selectedItemId]);return <article className="image-container-card"><Handle type="target" position={Position.Left} className="node-handle"/><Handle type="source" position={Position.Right} className="node-handle"/><header><strong>{node.name}</strong><span>{node.items.length} 张 · 逐张执行</span></header><div className="image-container-grid">{node.items.length?node.items.map((item,index)=><figure key={item.id} className={`container-item nodrag nopan ${selectedItemId===item.id?'is-selected':''}`} draggable onPointerDown={event=>{event.stopPropagation();setSelectedItemId(item.id)}} onClick={event=>{event.stopPropagation();setSelectedItemId(item.id)}} onDragStart={event=>{setSelectedItemId(item.id);event.dataTransfer.effectAllowed='move';event.dataTransfer.setData('application/x-pixel-flow-container-item',JSON.stringify({containerId:node.id,itemId:item.id}))}} aria-selected={selectedItemId===item.id} title="点击选中，拖到画布空白处移出容器"><img src={data.assets[item.assetId]} alt="" style={{width:"100%",height:"auto",maxHeight:220,objectFit:"contain"}}/><button className="container-item-remove nodrag" title="移出到画布" aria-label="将图片移出容器" onPointerDown={event=>event.stopPropagation()} onClick={event=>{event.stopPropagation();void s.removeImageFromContainer(node.id,item.id,{x:node.position.x+(node.width??360)+80,y:node.position.y+index*90})}}>移出</button></figure>):<p>将画布图片拖到这里</p>}</div></article>}
function TextResultCard({data}:{data:{node:Extract<CanvasNode,{kind:'text_result'}>}}){return <div className="text-result-card"><label>文字结果</label><textarea readOnly value={data.node.text}/><Handle type="source" position={Position.Right} className="node-handle"/></div>}
const nodeTypes={task:TaskCard,image:MediaCard,result:MediaCard,text_result:TextResultCard,image_container:ImageContainerCard};
const AssetLibrary=lazy(()=>import("./AssetLibrary"));

function RailIcon({kind}:{kind:'prompt'|'product'|'reference'|'api'}){return <PixelIcon name={kind as PixelIconName}/>}

async function droppedImages(event: DragEvent<HTMLElement>) {
  const localFiles = [...event.dataTransfer.files].filter(file => file.type.startsWith('image/'));
  if (localFiles.length) return localFiles;
  const url = event.dataTransfer.getData('text/uri-list').split('\n').find(value => /^https?:\/\//.test(value.trim()))?.trim();
  if (!url) return [];
  try {
    const blob = await fetch(url).then(response => response.blob());
    if (!blob.type.startsWith('image/')) return [];
    return [new File([blob], `dragged-image.${blob.type.split('/')[1] || 'png'}`, {type: blob.type})];
  } catch {
    return [];
  }
}

function clipboardImages(event: ClipboardEvent) {
  const files = [...event.clipboardData?.files ?? []].filter(file => file.type.startsWith('image/'));
  if (files.length) return files;
  return [...event.clipboardData?.items ?? []].filter(item => item.kind === 'file' && item.type.startsWith('image/')).map(item => item.getAsFile()).filter((file): file is File => Boolean(file));
}

function isEditableTarget(target: EventTarget | null) {
  return target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement || target instanceof HTMLElement && target.isContentEditable;
}

export function CanvasClipboardShortcuts(){const s=useStore();useEffect(()=>{const keydown=(event:KeyboardEvent)=>{if(isEditableTarget(event.target)||!(event.metaKey||event.ctrlKey))return;const key=event.key.toLowerCase();if(key==='c'&&s.copySelected()){event.preventDefault();void s.copySelectedImageToSystemClipboard();return}};const blur=()=>s.preferExternalPaste();window.addEventListener('keydown',keydown);window.addEventListener('blur',blur);return()=>{window.removeEventListener('keydown',keydown);window.removeEventListener('blur',blur)}},[s.copySelected,s.copySelectedImageToSystemClipboard,s.preferExternalPaste]);return null}

function GenerationSettings({onClose,onConfigured}:{onClose:()=>void,onConfigured:(value:boolean)=>void}){
  const emptyApiKeys=()=>Object.fromEntries(apiModels.map(([model])=>[model,''])) as Record<ApiImageModel,string>;
  const [apiConfigured,setApiConfigured]=useState<Record<ApiImageModel,boolean>>({"gpt-image-2":false,"gpt-image-2.5-sunburst":false,"gpt-image-2.5-flare":false}),[apiKeys,setApiKeys]=useState<Record<ApiImageModel,string>>(emptyApiKeys);
  const [teamConfigured,setTeamConfigured]=useState(false),[teamMemberToken,setTeamMemberToken]=useState(''),[teamOnlineCount,setTeamOnlineCount]=useState(0),[error,setError]=useState('');
  const [workerPlatforms,setWorkerPlatforms]=useState<WebProvider[]>(['chatgpt']);
  useEffect(()=>{void chrome.storage.local.get("pixelFlowWorkerPlatforms").then(v=>{const platforms=v.pixelFlowWorkerPlatforms;if(Array.isArray(platforms))setWorkerPlatforms(webProviders.filter(p=>platforms.includes(p)))})},[]);
  const togglePlatform=async(value:WebProvider)=>{
    const next=workerPlatforms.includes(value)?workerPlatforms.filter(p=>p!==value):[...workerPlatforms,value];
    if(!next.length){setError('请至少保留一个接单平台，或暂停接单');return}
    await saveSetting("config",{pixelFlowWorkerPlatforms:next});
    await chrome.storage.local.set({pixelFlowWorkerPlatforms:next});setWorkerPlatforms(next);setError('');
    void chrome.runtime.sendMessage({type:'TEAM_WEB_WORKER_SETTINGS_CHANGED'}).catch(()=>undefined)
  };
  const [workerRelayUrl,setWorkerRelayUrl]=useState(TEAM_TASKBOX_BASE_URL),[workerPairingCode,setWorkerPairingCode]=useState(''),[workerName,setWorkerName]=useState('网页生图机'),[workerId,setWorkerId]=useState(''),[workerEnabled,setWorkerEnabled]=useState(false),[workerPairing,setWorkerPairing]=useState(false);
  useEffect(()=>{void readApiKeyConfiguration().then(setApiConfigured);void readTeamGateway().then(value=>{const configured=Boolean(value.memberToken);setTeamConfigured(configured);if(configured)void readTeamWebAvailability().then(status=>setTeamOnlineCount(status.onlineCount)).catch(()=>setTeamOnlineCount(0))});void readTeamWebWorker().then(value=>{if(value.relayUrl)setWorkerRelayUrl(value.relayUrl);if(value.name)setWorkerName(value.name);setWorkerId(value.workerId);setWorkerEnabled(value.enabled)})},[]);
  const hasAnyApiKey=(draft=apiKeys,configured=apiConfigured)=>apiModels.some(([model])=>Boolean(draft[model].trim()||configured[model]));
  const save=async()=>{try{setError('');if(teamMemberToken.trim()){await saveTeamGateway(teamMemberToken);setTeamConfigured(true);const status=await readTeamWebAvailability();setTeamOnlineCount(status.onlineCount)}const nextConfigured={...apiConfigured};for(const [model] of apiModels){if(apiKeys[model].trim()){await saveApiKey(apiKeys[model],model);nextConfigured[model]=true}}setApiConfigured(nextConfigured);onConfigured(Boolean(hasAnyApiKey(apiKeys,nextConfigured)||teamMemberToken.trim()||teamConfigured));onClose()}catch(reason){setError(reason instanceof Error?reason.message:String(reason))}};
  const clearApi=async()=>{await Promise.all(apiModels.map(([model])=>clearApiKey(model)));setApiKeys(emptyApiKeys());setApiConfigured({"gpt-image-2":false,"gpt-image-2.5-sunburst":false,"gpt-image-2.5-flare":false});onConfigured(teamConfigured)};
  const clearTeam=async()=>{await clearTeamGateway();setTeamMemberToken('');setTeamConfigured(false);setTeamOnlineCount(0);onConfigured(hasAnyApiKey())};
  const pairWorker=async()=>{try{setError('');setWorkerPairing(true);const result=await pairTeamWebWorker(workerRelayUrl,workerPairingCode);setWorkerId(String(result.workerId));setWorkerName(typeof result.device?.name==='string'?result.device.name:'网页生图机');setWorkerEnabled(true);setWorkerPairingCode('')}catch(reason){setError(reason instanceof Error?reason.message:String(reason))}finally{setWorkerPairing(false)}};
  const toggleWorker=async()=>{try{const next=!workerEnabled;await setTeamWebWorkerEnabled(next);setWorkerEnabled(next);setError('')}catch(reason){setError(reason instanceof Error?reason.message:String(reason))}};
  const clearWorker=async()=>{await clearTeamWebWorker();setWorkerId('');setWorkerEnabled(false);setWorkerPairingCode('')};
  return <SettingsDialog className="api-settings-backdrop" labelledBy="api-settings-title" onClose={onClose}>
    <section className="api-settings"><header><div><strong id="api-settings-title">生图设置</strong><small>凭证只保存在当前浏览器本地</small></div><button type="button" onClick={onClose} aria-label="关闭生图设置">×</button></header><div className="api-settings-body"><fieldset><legend>个人 API</legend><label>接口地址<input value="https://aihub.rbmanon.cn/v1" readOnly/></label>{apiModels.map(([model,label])=><label key={model}>{label}<input className="api-key-input" type="password" autoComplete="off" value={apiKeys[model]} onChange={event=>setApiKeys(current=>({...current,[model]:event.target.value}))} placeholder={apiConfigured[model]?'已保存；留空表示不修改':'请输入完整 API Key'}/></label>)}<button type="button" onClick={()=>void clearApi()}>清除全部个人 Key</button></fieldset><fieldset><legend>团队成员</legend><p className="api-settings-note">团队任务箱由系统自动连接，只有已开启对应平台的执行机能接单。</p><label>成员令牌<input type="password" autoComplete="off" value={teamMemberToken} onChange={event=>setTeamMemberToken(event.target.value)} placeholder={teamConfigured?'已保存；留空表示不修改':'pfm_…'}/></label>{teamConfigured&&<p className="api-settings-note">{teamOnlineCount>0?`共享执行机在线：${teamOnlineCount} 台`:'当前没有在线执行机；任务仍可排队等待上线'}</p>}<button type="button" onClick={()=>void clearTeam()}>清除成员授权</button></fieldset><fieldset><legend>本机作为网页生图执行机</legend><p className="api-settings-note">接单平台（即时生效） · 只选本机已登录并获授权的平台，即梦须在执行机上开启「0积分畅用」，实际单价为 0 才会提交。</p><div className="task-segmented-toggle">{webProviders.map(value=><button type="button" key={value} aria-pressed={workerPlatforms.includes(value)} className={workerPlatforms.includes(value)?'is-active':''} onClick={()=>void togglePlatform(value)}>{webLabels[value]}</button>)}</div><label>任务箱地址<input type="url" value={workerRelayUrl} onChange={event=>setWorkerRelayUrl(event.target.value)} disabled={Boolean(workerId)}/></label>{workerId&&<p className="api-settings-note">设备名称：{workerName}</p>}{workerId?<><p className="api-settings-note">已配对：{workerId} · {workerEnabled?'正在接单':'已暂停'}</p><button type="button" onClick={()=>void toggleWorker()}>{workerEnabled?'暂停接单':'开始接单'}</button><button type="button" onClick={()=>void clearWorker()}>解除本机配对</button></>:<><p className="api-settings-note">设备名称由团队任务箱统一设置，配对后自动同步。</p><label>一次性配对码<input inputMode="numeric" value={workerPairingCode} onChange={event=>setWorkerPairingCode(event.target.value)} placeholder="8 位数字"/></label><button type="button" disabled={workerPairing||!workerPairingCode.trim()} onClick={()=>void pairWorker()}>{workerPairing?'正在配对…':'配对并开始接单'}</button></>}</fieldset><p className="api-settings-note">普通成员无需把本机配对成执行机；执行机的网页登录态不会上传。</p>{error&&<p className="status-detail" role="alert">{error}</p>}</div><footer><button type="button" onClick={onClose}>取消</button><button className="primary" type="button" onClick={()=>void save()}>保存</button></footer></section>
  </SettingsDialog>;
}

function ProjectDialog({mode,name,onClose,onRename,onDelete}:{mode:'rename'|'delete',name:string,onClose:()=>void,onRename:(name:string)=>void,onDelete:()=>void}){const [value,setValue]=useState(name);return <div className="project-dialog-backdrop" role="presentation" onMouseDown={event=>{if(event.target===event.currentTarget)onClose()}}><section className="project-dialog" role="dialog" aria-modal="true" aria-labelledby="project-dialog-title"><header><strong id="project-dialog-title">{mode==='rename'?'重命名画布':`删除“${name}”`}</strong><button onClick={onClose} aria-label="关闭">×</button></header>{mode==='rename'?<input aria-label="画布名称" autoFocus value={value} onChange={event=>setValue(event.target.value)} onKeyDown={event=>{if(event.key==='Enter'&&value.trim())onRename(value.trim());if(event.key==='Escape')onClose()}}/>:<p>此操作无法撤销，但不会删除在线 ChatGPT 对话。删除后可在存储空间中一键清理未使用图片。</p>}<footer><button onClick={onClose}>取消</button><button className={mode==='delete'?'danger':'primary'} disabled={mode==='rename'&&!value.trim()} onClick={()=>mode==='rename'?onRename(value.trim()):onDelete()}>{mode==='rename'?'保存':'删除画布'}</button></footer></section></div>}

function ProjectFit({projectId}:{projectId:string}){
  const {fitView,viewportInitialized}=useReactFlow();
  const nodes=useNodes();
  const width = useFlowStore(state => state.width);
  const height = useFlowStore(state => state.height);
  const initialized=useNodesInitialized();
  const fittedProject=useRef<string|null>(null);
  useEffect(()=>{fittedProject.current=null},[projectId]);
  useEffect(()=>{
    if(!viewportInitialized||!initialized||!width||!height||!nodes.length||nodes.some(node=>node.data.projectId!==projectId)||fittedProject.current===projectId)return;
    // Queue once: fitView itself updates nodes, so mark it before the next render.
    fittedProject.current=projectId;
    void fitView(canvasFitOptions(nodes, width, height)).then(fitted=>{if(!fitted&&fittedProject.current===projectId)fittedProject.current=null});
  },[projectId,nodes,initialized,viewportInitialized,fitView,width,height]);
  return <CanvasZoom onFit={() => {
    if (nodes.length && initialized) void fitView(canvasFitOptions(nodes, width, height));
  }}/>;
}

function CanvasSwitcher({projects,currentId,onOpen,onRename,onCreate,onManage}:{projects:Project[],currentId:string,onOpen:(id:string)=>void,onRename:(id:string,name:string)=>Promise<void>,onCreate:()=>void,onManage:()=>void}){
  const [open,setOpen]=useState(false),[query,setQuery]=useState(''),[editingId,setEditingId]=useState<string|null>(null),[nameDraft,setNameDraft]=useState('');
  const cancelRename=useRef(false);
  const root=useRef<HTMLDivElement>(null),current=projects.find(project=>project.id===currentId);
  const filtered=projects.filter(project=>project.name.toLowerCase().includes(query.trim().toLowerCase()));
  useEffect(()=>{if(!open)return;const pointer=(event:PointerEvent)=>{if(!event.composedPath().includes(root.current!))setOpen(false)};const key=(event:KeyboardEvent)=>{if(event.key==='Escape')setOpen(false)};window.addEventListener('pointerdown',pointer);window.addEventListener('keydown',key);return()=>{window.removeEventListener('pointerdown',pointer);window.removeEventListener('keydown',key)}},[open]);
  const close=()=>{setOpen(false);setQuery('');setEditingId(null)};
  const startRename=(project:Project)=>{cancelRename.current=false;setEditingId(project.id);setNameDraft(project.name)};
  const finishRename=async(project:Project)=>{if(cancelRename.current){cancelRename.current=false;return}const next=nameDraft.trim();setEditingId(null);if(next&&next!==project.name)await onRename(project.id,next)};
  return <div className="canvas-switcher" ref={root}><button type="button" className="canvas-switcher__trigger" aria-haspopup="listbox" aria-expanded={open} onClick={()=>setOpen(value=>!value)}><i className="canvas-switcher__status" aria-hidden="true"/><span>{current?.name||'选择画布'}</span><PixelIcon name="caretDown" className="canvas-switcher__caret"/></button>{open&&<section className="canvas-switcher__menu"><header>切换画布</header>{projects.length>6&&<input autoFocus aria-label="搜索画布" value={query} onChange={event=>setQuery(event.target.value)} placeholder="搜索画布"/>}<div className="canvas-switcher__list" role="listbox" aria-label="切换画布">{filtered.map(project=><div className="canvas-switcher__item" role="option" aria-selected={project.id===currentId} key={project.id}>{editingId===project.id?<><i aria-hidden="true"/><input className="canvas-switcher__rename" aria-label={`重命名画布 ${project.name}`} autoFocus value={nameDraft} onChange={event=>setNameDraft(event.target.value)} onBlur={()=>void finishRename(project)} onKeyDown={event=>{if(event.key==='Enter'&&nameDraft.trim())event.currentTarget.blur();if(event.key==='Escape'){cancelRename.current=true;setEditingId(null)}}}/></>:<><button type="button" className="canvas-switcher__open" onClick={()=>{if(project.id!==currentId)onOpen(project.id);close()}}><i aria-hidden="true"/><span>{project.name}</span></button><button type="button" className="canvas-switcher__edit" aria-label={`重命名画布 ${project.name}`} title="重命名" onClick={()=>startRename(project)}><PixelIcon name="edit"/></button></>}</div>)}{!filtered.length&&<p>没有匹配的画布</p>}</div><footer><button type="button" onClick={()=>{onCreate();close()}}><PixelIcon name="plus"/>新建</button><button type="button" onClick={()=>{onManage();close()}}><PixelIcon name="settings"/>管理</button></footer></section>}</div>
}


export function App(){const s=useStore();const file=useRef<HTMLInputElement>(null);const flow=useRef<Pick<ReactFlowInstance,'screenToFlowPosition'>>(null);const updateNodeInternals=useUpdateNodeInternals();const [settingsOpen,setSettingsOpen]=useState(false);const [generationConfigured,setGenerationConfigured]=useState(false);const [projectDialog,setProjectDialog]=useState<'rename'|'delete'|null>(null);const [edgeMenu,setEdgeMenu]=useState<{id:string,x:number,y:number}|null>(null);const [libraryTab,setLibraryTab]=useState<LibraryTab|null>(null);const [managementTab,setManagementTab]=useState<LibraryTab|'canvas'|null>(null);const [storageOpen,setStorageOpen]=useState(false);useEffect(()=>{void s.initialize();void Promise.all([readApiKey(),hasTeamGateway()]).then(([key,team])=>setGenerationConfigured(Boolean(key||team)))},[]);useEffect(()=>{const open=()=>setSettingsOpen(true);window.addEventListener('pixel-flow:open-api-settings',open);return()=>window.removeEventListener('pixel-flow:open-api-settings',open)},[]);useEffect(()=>{const active=(event:Event)=>setManagementTab((event as CustomEvent<{tab?:LibraryTab|'canvas'|null}>).detail?.tab??null);window.addEventListener('pixel-flow:native-management-active',active);return()=>window.removeEventListener('pixel-flow:native-management-active',active)},[]);useEffect(()=>{const paste=(event:ClipboardEvent)=>{if(isEditableTarget(event.target))return;if(s.prefersCopied()){event.preventDefault();void s.pasteCopied();return}const files=clipboardImages(event);if(files.length){event.preventDefault();const position=flow.current?.screenToFlowPosition({x:window.innerWidth/2,y:window.innerHeight/2})??{x:620,y:220};const target=s.selected.length===1&&s.project?.graph.nodes.find(node=>node.id===s.selected[0]&&node.kind==='task')?s.selected[0]:undefined;void s.addImages(files,position,target);return}if(s.hasCopied()){event.preventDefault();void s.pasteCopied()}};window.addEventListener('paste',paste);return()=>window.removeEventListener('paste',paste)},[s.addImages,s.hasCopied,s.pasteCopied,s.prefersCopied,s.project,s.selected]);useEffect(()=>{const keydown=(event:KeyboardEvent)=>{if(isEditableTarget(event.target))return;if((event.metaKey||event.ctrlKey)&&event.key.toLowerCase()==='z'){event.preventDefault();void s.restoreDeleted();return}if(event.key==='Backspace'||event.key==='Delete'){event.preventDefault();void s.deleteSelected()}};window.addEventListener('keydown',keydown);return()=>window.removeEventListener('keydown',keydown)},[s.deleteSelected,s.restoreDeleted]);useEffect(()=>{const refresh=async(event:Event)=>{const detail=(event as CustomEvent<{projectId?:string,selectedNodeIds?:string[]}>).detail;const projectId=detail?.projectId??s.project?.id;if(projectId){await s.openProject(projectId);if(detail?.selectedNodeIds?.length)s.setSelected(detail.selectedNodeIds)}};window.addEventListener('pixel-flow:project-refresh',refresh);return()=>window.removeEventListener('pixel-flow:project-refresh',refresh)},[s.project?.id,s.openProject,s.setSelected]);const storedNodes=useMemo<Node[]>(()=>s.project?.graph.nodes.filter(n=>n.kind!=='text'&&!((n.kind==='task'||n.kind==='image')&&n.hidden)).map(n=>({id:n.id,type:n.kind,position:n.position,style:n.kind==='image'||n.kind==='result'?{width:n.width??320,height:n.height??320}:n.kind==='image_container'?{width:n.width??360,height:n.height??150}:undefined,data:{node:n,projectId:s.project!.id,url:(n.kind==='image'||n.kind==='result')?s.assets[n.assetId]:undefined,assets:s.assets,inputImages:n.kind==='task'?taskInputPreviews(s.project!,n,s.assets):[]},selected:s.selected.includes(n.id)}))??[],[s.project,s.assets,s.selected]);const [nodes,setNodes,applyNodeChanges]=useNodesState<Node>(storedNodes);
  const pendingMoves=useMemo(()=>new Map<string,Node['position']>(),[s.project?.id]);
  useEffect(()=>{
    setNodes(current => reconcileCanvasNodes(current, storedNodes, pendingMoves));
    const nodeIds=storedNodes.map(node=>node.id);let secondFrame=0;const firstFrame=requestAnimationFrame(()=>{updateNodeInternals(nodeIds);secondFrame=requestAnimationFrame(()=>updateNodeInternals(nodeIds))});return()=>{cancelAnimationFrame(firstFrame);cancelAnimationFrame(secondFrame)}},[storedNodes,setNodes,updateNodeInternals,pendingMoves]);
  const nodesInitialized=useNodesInitialized();
  useEffect(()=>{window.dispatchEvent(new CustomEvent('pixel-flow:canvas-selection-changed',{detail:{selectedNodeIds:[...s.selected]}}))},[s.selected]);
  const edges=useMemo(()=>{const project=s.project;if(!project)return[];const visible=new Set(project.graph.nodes.filter(node=>node.kind!=='text'&&!((node.kind==='task'||node.kind==='image')&&node.hidden)).map(node=>node.id));const persisted=project.graph.edges.filter(edge=>visible.has(edge.source)&&visible.has(edge.target));const represented=new Set(persisted.filter(edge=>edge.kind==='output').map(edge=>edge.target));const repaired=project.graph.nodes.filter((node):node is Extract<CanvasNode,{kind:'result'}>=>node.kind==='result'&&visible.has(node.taskId)&&!represented.has(node.id)).map(node=>({id:`repaired-output-${node.id}`,source:node.taskId,target:node.id,kind:'output' as const}));return[...persisted,...repaired].map(edge=>{const output=edge.kind==='output';return{id:edge.id,source:edge.source,target:edge.target,animated:output,className:output?'task-result-edge':undefined,style:{stroke:edgeMenu?.id===edge.id?'#ff6f61':'#6f3cff',strokeWidth:edgeMenu?.id===edge.id?3:2,strokeDasharray:output?'7 5':undefined}}})},[s.project,edgeMenu?.id,nodesInitialized]);
  const edge={id:edgeMenu?.id??''};
  if(!s.ready||!s.project)return <div className="loading">正在打开 Pixel Flow</div>;
  const center={x:620,y:220};return <main className={`app ${libraryTab?'library-open':''}`} tabIndex={-1}><CanvasSwitcher projects={s.projects} currentId={s.project.id} onOpen={id=>void s.openProject(id)} onRename={(id,name)=>s.renameProject(name,id)} onCreate={()=>void s.createProject()} onManage={()=>{setLibraryTab(null);window.dispatchEvent(new Event('pixel-flow:open-canvas-management'))}}/>
    <header className="topbar"><div className="brand"><span><PixelFlowMark/></span><div><strong>Pixel Flow</strong><small>AI 创意任务画布</small></div></div><div className="project"><select value={s.project.id} onChange={e=>s.openProject(e.target.value)}>{s.projects.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}</select><button title="新建画布" onClick={()=>s.createProject()}><PixelIcon name="plus"/></button><button title="重命名画布" onClick={()=>setProjectDialog('rename')}><PixelIcon name="edit"/></button><button title="删除画布" onClick={()=>setProjectDialog('delete')}><PixelIcon name="trash"/></button></div><div className="top-actions"><span title={storageBackend==='sqlite'?'Bridge 已连接，当前使用 SQLite':'Bridge 未连接，当前使用浏览器兼容存储'}><i/>{storageBackend==='sqlite'?'本地 SQLite 已连接':'浏览器兼容模式'}</span><button className="api-settings-button" data-configured={generationConfigured} title={generationConfigured?'生图服务已配置':'生图服务未配置'} onClick={()=>setSettingsOpen(true)}>生图设置</button><button title="备份画布" onClick={()=>s.backup()}><PixelIcon name="save"/></button></div></header>
    <nav className="toolbar"><button className="active" title="选择与移动"><PixelIcon name="select"/></button><button title="上传图像" onClick={()=>file.current?.click()}><PixelIcon name="image"/></button><button title="新建图片容器" onClick={()=>{const position=flow.current?.screenToFlowPosition({x:window.innerWidth/2,y:window.innerHeight/2})??center;void s.addImageContainer(position,s.selected)}}><PixelIcon name="imageContainer"/></button><button title="新增任务" onClick={()=>{const position=flow.current?.screenToFlowPosition({x:window.innerWidth/2,y:window.innerHeight/2})??center;const sources=s.selected.filter(id=>s.project?.graph.nodes.some(node=>node.id===id&&(node.kind==='image'||node.kind==='result'||node.kind==='image_container')));void s.addTask(position,sources)}}><PixelIcon name="task"/></button><button title="新增图片放大任务" aria-label="新增图片放大任务" onClick={()=>{const position=flow.current?.screenToFlowPosition({x:window.innerWidth/2,y:window.innerHeight/2})??center;void s.addUpscaleTask(position,s.selected)}}><PixelIcon name="upscale"/></button><input ref={file} type="file" accept="image/*" multiple hidden onChange={e=>{const files=[...e.currentTarget.files??[]];const position=flow.current?.screenToFlowPosition({x:window.innerWidth/2,y:window.innerHeight/2})??center;const target=s.selected.length===1&&s.project?.graph.nodes.find(node=>node.id===s.selected[0]&&node.kind==='task')?s.selected[0]:undefined;if(files.length)void s.addImages(files,position,target);e.currentTarget.value=''}}/></nav>
    <nav className="native-library-rail" aria-label="创意资产库"><button className={`native-rail-mark ${managementTab==='canvas'?'active':''}`} onClick={()=>{setLibraryTab(null);window.dispatchEvent(new Event('pixel-flow:open-canvas-management'))}} title="画布管理"><span className="pf-wordmark">PF</span></button><button className={managementTab==='prompts'?'active':''} onClick={()=>{setLibraryTab(null);window.dispatchEvent(new CustomEvent('pixel-flow:open-legacy-library',{detail:{tab:'prompts',selectedNodeIds:s.selected}}))}} title="提示词库"><RailIcon kind="prompt"/></button><button className={managementTab==='products'?'active':''} onClick={()=>{setLibraryTab(null);window.dispatchEvent(new CustomEvent('pixel-flow:open-legacy-library',{detail:{tab:'products',selectedNodeIds:s.selected}}))}} title="产品素材库"><RailIcon kind="product"/></button><button className={managementTab==='references'?'active':''} onClick={()=>{setLibraryTab(null);window.dispatchEvent(new CustomEvent('pixel-flow:open-legacy-library',{detail:{tab:'references',selectedNodeIds:s.selected}}))}} title="图库"><RailIcon kind="reference"/></button><span className="native-rail-spacer"/><button className={settingsOpen?'active':''} aria-haspopup="dialog" aria-expanded={settingsOpen} onClick={()=>setSettingsOpen(true)} title="生图设置"><RailIcon kind="api"/></button><button className={storageOpen?'active':''} aria-haspopup="dialog" aria-expanded={storageOpen} onClick={()=>setStorageOpen(true)} title="存储空间"><PixelIcon name="storage"/></button></nav>
    <section className="stage" onDragOver={event=>{event.preventDefault();event.currentTarget.classList.add('is-dragging-image')}} onDragLeave={event=>{if(event.currentTarget===event.target)event.currentTarget.classList.remove('is-dragging-image')}} onDrop={async event=>{event.preventDefault();event.currentTarget.classList.remove('is-dragging-image');const position=flow.current?.screenToFlowPosition({x:event.clientX,y:event.clientY});if(!position)return;const containerItem=event.dataTransfer.getData('application/x-pixel-flow-container-item');if(containerItem){try{const {containerId,itemId}=JSON.parse(containerItem) as {containerId:string,itemId:string};await s.removeImageFromContainer(containerId,itemId,position);return}catch{return}}const libraryItem=readLibraryDrag(event.dataTransfer);if(libraryItem?.kind==='media'){await s.addExistingAsset(libraryItem.assetId,libraryItem.name,position);return}const target=s.selected.length===1&&s.project?.graph.nodes.find(node=>node.id===s.selected[0]&&node.kind==='task')?s.selected[0]:undefined;const images=await droppedImages(event);if(images.length)await s.addImages(images,position,target)}}><ReactFlow onInit={instance=>{flow.current=instance}} nodeTypes={nodeTypes} nodes={nodes} edges={edges} onConnect={(c:Connection)=>c.source&&c.target&&s.connect(c.source,c.target)} onEdgeClick={(event,edge)=>{const source=s.project?.graph.edges.find(item=>item.id===edge.id);if(source?.kind==='output')return;event.stopPropagation();setEdgeMenu({id:edge.id,x:event.clientX,y:event.clientY})}} onPaneClick={()=>setEdgeMenu(null)} onNodesChange={changes=>{
        applyNodeChanges(changes);
        const selection=changes.filter(c=>c.type==='select');
        if(selection.length){
          const selected=new Set(useStore.getState().selected);
          for(const c of selection)c.selected?selected.add(c.id):selected.delete(c.id);
          s.setSelected([...selected]);
        }
        const positions=finishedPositions(changes);
        if(!positions.size)return;
        for(const [id,point] of positions)pendingMoves.set(id,point);
        void s.moveNodes(positions).catch(error=>{
          console.error("保存节点位置失败",error);
          if(useStore.getState().project?.id===s.project?.id)void s.refresh(s.project?.id);
        }).finally(()=>{
          for(const [id,point] of positions)if(pendingMoves.get(id)===point)pendingMoves.delete(id);
        });
      }} minZoom={CANVAS_MIN_ZOOM} maxZoom={CANVAS_MAX_ZOOM} deleteKeyCode={null} selectionOnDrag selectionMode={SelectionMode.Partial} panOnDrag={[1,2]} panOnScroll panOnScrollSpeed={1} zoomOnScroll={false} zoomOnPinch zoomOnDoubleClick={false}><ProjectFit projectId={s.project.id}/><Background variant={undefined} color="#aeb4be" gap={14} size={1}/></ReactFlow></section>{libraryTab&&<Suspense fallback={<aside className="native-library-panel loading">正在打开资产库</aside>}><AssetLibrary tab={libraryTab} onClose={()=>setLibraryTab(null)}/></Suspense>}{storageOpen&&<StorageManager onClose={()=>setStorageOpen(false)}/>} {edgeMenu&&<button className="edge-disconnect" style={{left:edgeMenu.x,top:edgeMenu.y}} onClick={async()=>{await s.disconnectEdge(edge.id);setEdgeMenu(null)}}>断开</button>}{settingsOpen&&<GenerationSettings onClose={()=>setSettingsOpen(false)} onConfigured={setGenerationConfigured}/>} {projectDialog&&<ProjectDialog mode={projectDialog} name={s.project.name} onClose={()=>setProjectDialog(null)} onRename={async name=>{await s.renameProject(name);setProjectDialog(null)}} onDelete={async()=>{await s.deleteProject();setProjectDialog(null)}}/>}
  </main>}
