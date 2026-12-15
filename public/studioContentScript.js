// @ts-check
(() => {
  // Injection during document_idle can race the manifest listener.
  if (globalThis.__pixelFlowStudioInstalled) return;
  globalThis.__pixelFlowStudioInstalled=true;
  const provider = location.hostname === "jimeng.jianying.com" ? "jimeng" : "midjourney";
  const jm = provider === "jimeng";
  const all = (selector, root = document) => Array.from(root.querySelectorAll(selector));
  const visible = e => e && e.getClientRects().length && getComputedStyle(e).visibility !== "hidden";
  const find = (selector, root = document) => all(selector, root).find(visible);
  const sleep = ms => globalThis.__pixelFlowDelay?.(ms) ?? new Promise(resolve => setTimeout(resolve, ms));
  const normalize = text => String(text ?? "").replace(/[\s\u200b]+/g,"").toLowerCase();
  const rootSelector = '[data-testid="dreamina.generator"][data-generator-type="image"]';
  const jobLinks = () => all('a[href^="/jobs/"]');
  const jobId = link => link.pathname.split("/")[2];
  const jmRows = () => all("[data-generated-record-key]");
  const rowId = row => row.dataset.generatedRecordKey;
  let active = false;

  function checkErrors(awaitingRecord=false) {
    const notice = all('[role="alert"],[role="dialog"],.lv-message,.lv-notification').filter(visible)
      .map(node => node.innerText).join(" ");
    if (/安全验证|请完成验证|verify you are human|captcha/i.test(notice)) throw Error("请先在网页完成验证");
    if (/请先登录|登录后使用|sign in to|log in to/i.test(notice)) throw Error("请先在浏览器登录生图平台");
    // A page-wide credit reminder is not a rejection of a job already in progress.
    if (jm && awaitingRecord) {
      const reason=notice.match(/积分不足|次数已用完|额度不足/)?.[0];
      if (reason) throw Error("即梦提交后提示「"+reason+"」，未确认生成记录，请检查网页，未重发");
    }
    if (!jm && /积分不足|次数已用完|额度不足|out of fast hours|subscription required|purchase a plan/i.test(notice)) throw Error("网页生图额度不足或需要订阅");
    if (/上传失败|无法上传|upload failed|invalid parameter|banned prompt|moderation alert/i.test(notice)) throw Error("网站拒绝了参考图或提示词，请检查网页提示");
  }

  // DOM changes wake hidden tabs before their throttled timer ticks.
  function pageChange(ms) {
    if (globalThis.__pixelFlowDelay || !document.hidden || !document.body) return sleep(ms);
    return new Promise(resolve=>{
      const done=()=>{observer.disconnect();clearTimeout(timer);resolve(undefined);};
      const observer=new MutationObserver(done);
      const timer=setTimeout(done,ms);
      observer.observe(document.body,{childList:true,subtree:true,attributes:true,attributeFilter:["src","aria-busy","disabled"]});
    });
  }

  async function waitFor(get, detail, timeout=20000) {
    const end=Date.now()+timeout;
    do {
      checkErrors();
      const value=get();
      if (value) return value;
      await pageChange(250);
    } while (Date.now()<end);
    throw Error(detail);
  }

  function filesFor(images) {
    const transfer=new DataTransfer();
    for (const [i,image] of images.entries()) {
      const bytes=Uint8Array.from(atob(image.base64), c=>c.charCodeAt(0));
      transfer.items.add(new File([bytes], image.name || "ref-"+i+".png", {type:image.mimeType || "image/png"}));
    }
    return transfer;
  }

  async function setRatio(root, ratio) {
    if (!ratio || ratio==="auto") return;
    if (!/^\d+:\d+$/.test(ratio)) throw Error("即梦比例无效");
    const trigger=()=>all("button",root).find(e=>visible(e)&&/^(智能|\d+:\d+)/.test(e.innerText.trim()));
    if (trigger()?.innerText.trim().startsWith(ratio)) return;
    trigger()?.click();
    const choice=await waitFor(()=>all('input[type=radio]').find(e=>e.value===ratio&&visible(e.parentElement)),"即梦当前模型不支持所选比例",3500);
    choice.click();
    await waitFor(()=>trigger()?.innerText.trim().startsWith(ratio),"即梦比例未生效",3000);
    if (visible(choice.parentElement)) trigger()?.click();
  }

  // Jimeng paints a discounted price before the user's free plan loads.
  // The switch can turn on a render before the actual price reaches zero.
  function jimengPriceIssue(root) {
    const switches=all('[role="switch"][aria-label="0积分畅用"]',root).filter(visible);
    if (switches.length!==1) return "未识别到「0积分畅用」开关";
    if (switches[0].getAttribute("aria-checked")!=="true") return "「0积分畅用」未开启";
    const prices=all('[class*="actual-credits"]',root).filter(visible);
    const price=prices.length===1 ? normalize(prices[0].innerText) : "";
    if (!/^\d+(?:\.\d+)?\/张$/.test(price)) return "未能确认实际单价";
    if (!/^0(?:\.0+)?\/张$/.test(price)) return "当前价格为 "+price+"，仅允许 0 积分";
  }

  async function waitForJimengSubmit(root) {
    const ready=()=>find('button[data-testid="dreamina.generator.submit"]:not(:disabled)',root);
    await waitFor(ready,"即梦生成按钮未就绪，未提交");
    await sleep(1500);
    const end=Date.now()+12000;
    do {
      checkErrors();
      const button=ready();
      if (button && !jimengPriceIssue(root)) return button;
      await pageChange(250);
    } while (Date.now()<end);
    throw Error("即梦"+(jimengPriceIssue(root) || "生成按钮未就绪")+"，未提交");
  }

  async function prepareJimeng(input, status) {
    await status("sending","等待即梦编辑器加载");
    const readyRoot=()=>all(rootSelector).find(current=>
      find('button[data-testid="dreamina.generator.submit"]',current) &&
      find('[contenteditable=true][aria-label="提示词"]',current));
    const root=await waitFor(readyRoot,"请检查即梦登录和图片生成页面",65000);
    const editor=find('[contenteditable=true][aria-label="提示词"]',root);
    const previews=()=>all('[class*="reference-item"][data-index]',root).filter(e=>
      !e.querySelector('[aria-label="上传参考"]') && (e.querySelector("img,[style*=background-image]") || e.querySelector('[aria-label*="删除"],[aria-label*="移除"]')));
    if (previews().length || (editor.innerText.trim() && !editor.querySelector(".is-editor-empty,[data-placeholder]") && !editor.innerText.includes("上传参考图、输入文字"))) throw Error("即梦输入区已有草稿或附件，请先清空");
    if (input.images.length) {
      await status("uploading","上传即梦参考图");
      editor.focus();
      for (const [i,image] of input.images.entries()) {
        const transfer=filesFor([image]);
        editor.dispatchEvent(new ClipboardEvent("paste",{bubbles:true,cancelable:true,clipboardData:transfer}));
        await sleep(1100);
        if (previews().length===i && !find('[aria-busy=true],[role=progressbar]',root)) {
          for (const type of ["dragenter","dragover","drop"]) editor.dispatchEvent(new DragEvent(type,{bubbles:true,cancelable:true,dataTransfer:transfer}));
        }
        await waitFor(()=>previews().length===i+1,"即梦未确认第 "+(i+1)+" 张参考图，已停止发送",18000);
        await waitFor(()=>!find('[aria-busy=true],[role=progressbar]',root),"即梦参考图仍在上传",30000);
      }
    }
    await setRatio(root,input.ratio);
    editor.focus();
    if (!document.execCommand("insertText",false,input.prompt)) throw Error("即梦无法填写提示词");
    await waitFor(()=>normalize(editor.textContent).includes(normalize(input.prompt)),"即梦提示词写入不完整",3500);
    await status("sending","等待即梦确认 0 积分/张");
    const submit=await waitForJimengSubmit(root);
    const count=Number(find('[aria-label^="选择生成数量"]',root)?.ariaLabel?.match(/\d+/)?.[0] || 1);
    let sent=false;
    return {count,send:()=>{
      if (sent) throw Error("即梦已提交，未重复发送");
      if (!submit.isConnected || submit.disabled || !editor.isConnected || !normalize(editor.textContent).includes(normalize(input.prompt))) throw Error("即梦输入栏或提示词发生变化，未提交");
      if (previews().length!==input.images.length) throw Error("即梦附件数不一致，未提交");
      // The worker persists the baseline (and may wait for a team heartbeat)
      // between preparation and the click. Recheck synchronously at dispatch.
      const issue=jimengPriceIssue(root);
      if (issue) throw Error("即梦"+issue+"，未提交");
      sent=true;
      submit.click();
    }};
  }

  function mjPrompt(text,ratio) {
    if (/--(?:repeat|r|video|batch)(?:\s|$)/i.test(text)) throw Error("请移除重复生成或视频参数");
    if (!ratio || ratio==="auto") return text;
    if (!/^\d+:\d+$/.test(ratio)) throw Error("Midjourney 比例无效");
    return text.replace(/(?:^|\s)--(?:ar|aspect)\s+\d+:\d+/gi,"").trim()+" --ar "+ratio;
  }

  const refKey=image=>new URL(image.src).pathname;
  const mjAttachments=()=>find('button[aria-label^="Attachments"]');
  const mjPreviews=dialog=>all('[role=group][aria-label^="Image "] img',dialog);
  const hasAttachments=()=>!!mjAttachments()?.ariaLabel?.includes("·");

  // Only operate on the composer's selection, never on the uploads library.
  async function clearMjReferences(dialog) {
    // The site re-renders and renumbers the remaining images after each removal.
    for (let count=mjPreviews(dialog).length;count>0;count=mjPreviews(dialog).length) {
      const remove=all('button[aria-label^="Remove Image "]',dialog).at(-1);
      if (!remove) throw Error("Midjourney 未找到附件移除按钮，未提交");
      remove.click();
      await waitFor(()=>mjPreviews(dialog).length<count,"Midjourney 附件未移除，未提交",4000);
    }
  }

  function sendMjPrompt(editor) {
    const bar=editor.closest('[role=listbox]')?.parentElement;
    const buttons=bar ? all("button",bar).filter(b=>visible(b)&&b.type==="submit") : [];
    if (buttons.length===1) {
      if (buttons[0].disabled) throw Error("Midjourney 发送按钮不可用，未提交");
      buttons[0].click();
    } else {
      editor.dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",code:"Enter",keyCode:13,which:13,bubbles:true,cancelable:true}));
    }
  }

  async function prepareMidjourney(input,status) {
    await status("sending","等待 Midjourney 创作页加载");
    // The history column may never paint in a background tab. Wait for the
    // composer itself. Preserve the loaded jobs as a baseline before sending.
    const editor=await waitFor(()=>{
      const bar=find('textarea#desktop_input_bar,textarea[aria-label=Prompt]');
      const attach=mjAttachments();
      return bar && !bar.disabled && !bar.readOnly && attach && !attach.disabled && bar;
    },"Midjourney 编辑器未就绪，请检查登录或创作页，未发送",40000);
    // The worker can replace a stalled, untouched composer. Claim it before
    // changing a draft or attachment so a late page can never click Send.
    if (input.mjAttempt!==undefined) {
      input.mjStage="editing";
      await status("sending","Midjourney 编辑器已就绪，核对输入");
    }
    const text=mjPrompt(input.prompt,input.ratio);
    const checkDraft=()=>{
      if (editor.value.trim() && editor.value!==text) throw Error("Midjourney 有其他文字草稿，已保留，未提交");
    };
    checkDraft();
    const attachments=mjAttachments();
    if (!attachments || find('button[aria-label^="Video ·"]')) throw Error("请将 Midjourney 创作类型切换至 Image");
    const clear=attachments.querySelector('[role=button][aria-label="Clear all"]');
    if (hasAttachments() && clear) {
      clear.click();
      await waitFor(()=>mjAttachments()&&!hasAttachments(),"Midjourney 附件未移除，未提交",4000);
    }
    if (input.images.length || hasAttachments()) {
      if (mjAttachments()?.getAttribute("aria-expanded")!=="true") mjAttachments()?.click();
      const dialog=await waitFor(()=>find('[role=dialog][aria-label=Attachments]'),"未找到 Midjourney 附件面板");
      const previews=()=>mjPreviews(find('[role=dialog][aria-label=Attachments]')||dialog);
      checkDraft();
      if (previews().length) await clearMjReferences(dialog);
      if (input.images.length) {
        await status("uploading","上传 Midjourney 参考图");
        if (previews().length || hasAttachments()) throw Error("Midjourney 附件发生变化，未提交");
        const file=dialog.querySelector('input[type=file][accept*="image"]');
        if (!file) throw Error("未找到 Midjourney 上传入口");
        file.files=filesFor(input.images).files;
        file.dispatchEvent(new Event("change",{bubbles:true}));
        await waitFor(()=>{
          const attached=previews();
          for(const image of attached) if(image.loading==="lazy") image.loading="eager";
          return attached.length===input.images.length && hasAttachments() &&
            attached.every(i=>i.complete&&i.naturalWidth&&i.src.startsWith("https://"));
        },"Midjourney 参考图上传不完整，未发送",45000);
      }
      input.refs=previews().map(refKey);
      mjAttachments()?.click();
    }
    editor.focus();
    checkDraft();
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value")?.set?.call(editor,text);
    editor.dispatchEvent(new InputEvent("input",{bubbles:true,inputType:"insertText",data:text}));
    await sleep(350);
    if (editor.value!==text) throw Error("Midjourney 提示词写入不完整");
    let sent=false;
    return {count:4,send:()=>{
      if (sent) throw Error("Midjourney 已提交，未重复发送");
      if (editor.value!==text||!editor.isConnected) throw Error("发送前提示词发生变化，未提交");
      if (hasAttachments()!==(input.images.length>0)) throw Error("Midjourney 附件状态不符，未提交");
      sent=true;
      sendMjPrompt(editor);
    }};
  }

  function matchesPrompt(text,prompt) {
    const needle=normalize(prompt.split(/\s+--\w/)[0]).slice(0,55);
    return needle.length>0 && normalize(text).includes(needle);
  }

  const jmImages=row=>all('[data-generated-record-body] [class*="image-record-item"] img',row);
  const jmKey=img=>(img.currentSrc||img.src||"").split("?")[0].split("~")[0].split("/").at(-1);
  // The service worker checks the original against this preview. A small
  // matching preview is enough to open the dialog, never to deliver a result.
  function jimengSources(images) {
    const sources=new Map();
    for (const image of images) {
      if (!image) continue;
      if (image.loading==="lazy") image.loading="eager";
      const src=image.currentSrc||image.src;
      const key=jmKey(image);
      if ((!image.complete || !image.naturalWidth || !image.naturalHeight) && !/^[0-9a-f]{32}$/i.test(key||"")) continue;
      if (key && /^https:\/\/p\d+-dreamina-sign\.byteimg\.com\/tos-/.test(src)) sources.set(key,src);
    }
    return [...sources.values()];
  }
  // Virtualized rows can coexist during a transition. Never merge by prompt alone.
  function uniqueJimengRows(rows) {
    const byKey=new Map(), groups=new Map();
    for (const row of rows) {
      const id=rowId(row),old=byKey.get(id);
      if (id && (!old || jmImages(row).length>jmImages(old).length)) byKey.set(id,row);
    }
    for(const row of byKey.values()){
      const keys=jmImages(row).map(jmKey);
      const key=keys.length && keys.every(k=>k && /^[a-f0-9]{32}$/i.test(k)) ? "img:"+keys.join(",") : "row:"+rowId(row);
      if (!groups.has(key)) groups.set(key,row);
    }
    return [...groups.values()];
  }
  function recordFor(input) {
    const known=new Set(input.baseline);
    if (jm) {
      let rows=uniqueJimengRows(jmRows().filter(e=>!known.has(rowId(e)) &&
        (input.recordId ? input.recordId===rowId(e) : matchesPrompt(e.textContent,input.prompt))));
      if(rows.length>1) {
        const exact=rows.filter(row=>normalize(row.textContent).includes(normalize(input.prompt)));
        if(exact.length===1) rows=exact;
      }
      if (!rows.length && input.recordId && input.recoveryWorkspace && !known.size &&
          new URL(input.recoveryWorkspace).searchParams.get("workspace")===new URL(location.href).searchParams.get("workspace")) {
        const allRows=uniqueJimengRows(jmRows());
        if (allRows.length===1 && normalize(allRows[0].textContent).includes(normalize(input.prompt))) rows=allRows;
      }
      if (rows.length>1) throw Error("即梦存在多条同名记录，请到网页核对，未自动认领");
      if (!rows.length) return;
      const row=rows[0];
      if (/生成失败|审核未通过|未通过审核|生成异常/.test(row.innerText)) throw Error("即梦生成失败，请检查平台记录");
      const images=jmImages(row);
      return {id:rowId(row),images,url:location.href};
    }
    const links=jobLinks().filter(link=>!known.has(jobId(link)) && !input.excludedJobs?.includes(jobId(link)) &&
      (input.recordId ? jobId(link)===input.recordId : matchesPrompt(link.ariaLabel||link.querySelector("img")?.alt||"",input.prompt)));
    // A late history paint may contain earlier jobs for the same short prompt.
    // With no baseline, pin only a job first seen while it is still in progress.
    if (!input.recordId && !known.size) {
      const stale=new Set();
      for (const link of links) {
        const img=link.querySelector("img");
        if ((img?.currentSrc||img?.src||"").startsWith("https://cdn.midjourney.com/"+jobId(link)+"/0_")) stale.add(jobId(link));
      }
      for (let i=links.length-1;i>=0;i--) if (stale.has(jobId(links[i]))) links.splice(i,1);
    }
    if (!links.length) return;
    const id=jobId(links[0]);
    if (links.some(e=>jobId(e)!==id)) throw Error("Midjourney 存在多条相同提示词任务，未自动认领");
    const sorted=links.sort((a,b)=>Number(new URL(a.href).searchParams.get("index"))-Number(new URL(b.href).searchParams.get("index")));
    return {id,images:sorted.map(e=>e.querySelector("img")),url:location.origin+"/jobs/"+id};
  }

  function midjourneyReady(record) {
    const slots=new Set();
    for (const image of record.images) {
      const src=image?.currentSrc||image?.src||"";
      const prefix="https://cdn.midjourney.com/"+record.id+"/";
      if (!src.startsWith(prefix)) continue;
      const match=/^0_([0-3])(?:_\d+_[A-Z]+)?\.(?:png|webp|jpe?g)(?:\?|$)/i.exec(src.slice(prefix.length));
      if (match) slots.add(match[1]);
    }
    return slots.size===4;
  }

  async function releaseReferences(refs) {
    if (!refs?.length) return;
    const button=mjAttachments();
    if (!button || !hasAttachments() || button.getAttribute("aria-expanded")==="true") return;
    button.click();
    try {
      const dialog=await waitFor(()=>find('[role=dialog][aria-label=Attachments]'),"附件面板未打开",2000);
      const current=mjPreviews(dialog);
      if (current.length!==refs.length || current.some((img,i)=>refKey(img)!==refs[i])) return;
      await clearMjReferences(dialog);
    } finally {
      if (button.getAttribute("aria-expanded")==="true") button.click();
    }
  }

  const openedCards=new WeakMap();
  // In a background tab the result button can be mounted without its lazy
  // thumbnail. Only use the single output card of the matched record. Never
  // click a reference, composer, regenerate button or an ambiguous card.
  function singleJimengPreview(row,prompt) {
    if (!row?.isConnected || !prompt?.trim() || !normalize(row.textContent).includes(normalize(prompt))) return;
    const cards=all('[data-generated-record-body] [class*="image-record-item"] [role=button][class*="image-card-container"]',row);
    globalThis.__pixelFlowCards=cards.length;
    if (cards.length!==1 || cards[0].getAttribute("aria-disabled")==="true") return;
    const dialog=find('[role=dialog]');
    const card=cards[0];
    if (!dialog) {
      if (Date.now()-(openedCards.get(card)??0)<4000) return;
      openedCards.set(card,Date.now());
      card.scrollIntoView?.({block:"center",behavior:"instant"});
      card.click();
      return;
    }
    if (!openedCards.has(card) || !normalize(dialog.textContent).includes(normalize(prompt))) return;
    const imgs=all('[class*="image-player-content"] [aria-label="预览 · 图片"] img,[class*="image-player-image"] img',dialog);
    const sources=jimengSources(imgs);
    if (sources.length!==1) return;
    return imgs.find(i=>(i.currentSrc||i.src)===sources[0]);
  }
  async function jimengDetail(image, src) {
    if (!image?.isConnected && !find('[role=dialog]')) throw Error("即梦未找到对应的生成图");
    const assetKey=url=>new URL(url).pathname.split("~")[0].split("/").at(-1);
    const key=assetKey(src);
    let nextClick=0;
    return waitFor(()=>{
      if (!find('[role=dialog]') && image?.isConnected && image.complete && image.naturalWidth &&
          Date.now()>=nextClick) {
        nextClick=Date.now()+3500;
        image.click();
      }
      return all('[role=dialog]').find(dialog=>
      all('img',dialog).some(i=>{
        if (!i.src || assetKey(i.src)!==key) return false;
        if (i.loading==="lazy") i.loading="eager";
        return i.complete && i.naturalWidth>0;
      }) &&
      all("button",dialog).some(b=>visible(b)&&!b.disabled&&(b.ariaLabel==="下载"||b.innerText.trim()==="下载")));},
      "即梦未加载对应原图的下载按钮，未回传预览",18000);
  }

  async function prepareJimengDownload(image,src) {
    const tile=image?.closest?.('[class*="image-record-item"]');
    const card=image?.closest?.('[role=button][class*="image-card-container"]');
    if(tile && card && image.isConnected && !find('[role=dialog]')) {
      const rect=image.getBoundingClientRect();
      const pos={clientX:rect.x+rect.width/2,clientY:rect.y+rect.height/2,view:window};
      for(const type of ["pointerover","mouseover","pointerenter","mouseenter","pointermove","mousemove"]){
        const Constructor=type.startsWith("pointer")?PointerEvent:MouseEvent;
        image.dispatchEvent(new Constructor(type,{...pos,bubbles:!type.endsWith("enter"),pointerType:"mouse"}));
      }
      const end=Date.now()+1800;
      do {
        const buttons=all('[role="button"][aria-label="下载"],button[aria-label="下载"]',tile);
        if (buttons.length===1 && !buttons[0].disabled && buttons[0].getAttribute("aria-disabled")!=="true" &&
            image.isConnected && (image.currentSrc||image.src)===src) return {method:"hover"};
        await sleep(120);
      } while(Date.now()<end);
    }
    return {method:"detail",dialog:await jimengDetail(image,src)};
  }

  async function getJimengFiles(id,sources) {
    const files=[];
    for (const src of sources) {
      const image=jmRows().filter(r=>rowId(r)===id).flatMap(row=>jmImages(row)).find(i=>(i.currentSrc||i.src)===src);
      const {dialog,method}=await prepareJimengDownload(image,src);
      try {
        const file=await chrome.runtime.sendMessage({type:"JIMENG_DOWNLOAD",recordId:id,src,method});
        if(!file?.base64)throw Error(file?.error||"即梦未返回原图");
        files.push(file);
      } finally {
        if (dialog && sources.length>1) {
          find('button[aria-label="关闭"]',dialog)?.click();
          await waitFor(()=>!visible(dialog),"即梦详情未关闭",3000);
        }
      }
    }
    return files;
  }

  async function execute(input,resume) {
    const address={projectId:input.projectId,taskId:input.taskId,browserProvider:provider,studioRun:input.studioRun};
    let conversationUrl, rejected=false;
    const send=async body=>{
      const reply=await chrome.runtime.sendMessage({...address,baseline:input.baseline,recordId:input.recordId,initialWorkspace:input.initialWorkspace,expectedCount:input.expectedCount,conversationUrl,
        mjAttempt:input.mjAttempt,mjStage:input.mjStage,...body});
      if (!reply?.accepted) {
        rejected=!!(input.mjAttempt!==undefined && !reply?.error);
        throw Error(reply?.error||"任务已失效");
      }
    };
    const status=(status,detail)=>send({type:"TASK_STATUS",status,detail});
    try {
      if (!input.prompt?.trim()) throw Error("请先填写生图提示词");
      if (!resume) {
        const prepared=await (jm ? prepareJimeng : prepareMidjourney)(input,status);
        input.expectedCount=prepared.count;
        if(jm) input.initialWorkspace=new URL(location.href).searchParams.get("workspace");
        input.baseline=jm ? jmRows().map(rowId) : [...new Set(jobLinks().map(jobId))];
        // Persist the observation state before the click. A navigation must never trigger a second click.
        if (input.mjAttempt!==undefined) {
          input.mjStage="dispatch";
          await status("sending","等待 Midjourney 确认作品编号，未重复发送");
        } else await status("generating","等待平台确认生成记录，未重复发送");
        input.submittedAt=Date.now();
        prepared.send();
      }
      let last="", stableSince=0, lastRow;
      const end=input.startedAt+19*60_000;
      while (Date.now()<end) {
        const record=recordFor(input);
        checkErrors(!record && !input.recordId);
        if (!record && !input.recordId && Date.now()-(input.submittedAt??input.startedAt)>160000) {
          throw Error("未识别到新生成记录，请检查网页，未自动重复发送");
        }
        if (record) {
          conversationUrl=record.url;
          if (!input.recordId || (jm && record.id!==input.recordId)) {
            input.recordId=record.id;
            if (input.mjAttempt!==undefined) input.mjStage="observing";
            await status("generating","已定位网页任务，等待生成完成");
            if (!jm) await releaseReferences(input.refs).catch(()=>{});
          }
          if (!jm) {
            // Only final grid thumbnails are eligible. Progressive frames lack the final file names.
            if (midjourneyReady(record)) {
              await send({type:"STUDIO_READY"});
              return;
            }
          } else {
            const row=jmRows().find(r=>rowId(r)===record.id);
            if (document.hidden && row && row!==lastRow) {
              lastRow=row;
              row.scrollIntoView({block:"center",behavior:"instant"});
            }
            let sources=jimengSources(record.images);
            if (!sources.length && input.expectedCount===1 && document.hidden &&
                Date.now()-(input.submittedAt??input.startedAt)>12000) {
              const preview=singleJimengPreview(row,input.prompt);
              if (preview) sources=jimengSources([preview]);
            }
            globalThis.__pixelFlowLoaded=sources.length;
            const signature=sources.map(src=>jmKey({src})).join("|");
            if (signature!==last) {last=signature;stableSince=Date.now();}
            if (sources.length===input.expectedCount && Date.now()-stableSince>=600) {
              await send({type:"TASK_STATUS",status:"generating",detail:"正在核对即梦原图",collectingOriginals:true});
              const originals=await getJimengFiles(record.id,sources);
              await send({type:"STUDIO_READY",originals});
              return;
            }
          }
        } else if(jm) {
          last="";
          globalThis.__pixelFlowLoaded=0;
        }
        await pageChange(650);
      }
      throw Error("等待生图超时，请检查网页记录，未自动重发");
    } catch (error) {
      if (!rejected) await send({type:"TASK_ERROR",reason:"studio_error",recovery:true,detail:error instanceof Error?error.message:String(error)}).catch(()=>{});
    }
  }

  chrome.runtime.onMessage.addListener((input,_sender,reply)=>{
    if (jm && input.type==="FIND_JIMENG_FILE") {
      void (async()=>{
        let counters="";
        const image=await waitFor(()=>{
          const rows=uniqueJimengRows(jmRows());
          counters="记录 "+rows.length;
          const row=rows.find(r=>((!input.recordId && rows.length===1) || rowId(r)===input.recordId || (input.assetKey &&
            all("img",r).some(i=>i.src.includes("/"+input.assetKey+"~")))) && matchesPrompt(r.textContent,input.prompt));
          if (!row || !normalize(row.textContent).includes(normalize(input.prompt))) return;
          if (document.hidden) row.scrollIntoView({block:"center",behavior:"instant"});
          const imgs=jmImages(row);
          const sources=jimengSources(imgs);
          const preview=sources.length===0 && singleJimengPreview(row,input.prompt);
          counters+="，图片 "+imgs.length+"，成图卡 "+(globalThis.__pixelFlowCards??0)+"，详情 "+Number(!!find('[role=dialog]'));
          return preview || (sources.length===1 && imgs.find(i=>(i.currentSrc||i.src)===sources[0]));
        },"即梦未找到同一生成记录的单图",18000).catch(error=>{throw Error(error.message+"（"+counters+"）")});
        const src=image.currentSrc||image.src;
        const {method}=await prepareJimengDownload(image,src);
        return {src,method};
      })().then(reply,error=>reply({error:String(error)}));
      return true;
    }
    if (input.type==="CHECK_STUDIO") {reply({provider,active,protocol:jm?3:2});return;}
    if (!["EXECUTE_STUDIO","RESUME_STUDIO"].includes(input.type) || input.browserProvider!==provider) return;
    if (active || !input.studioRun) {reply({accepted:false});return;}
    active=true;
    reply({accepted:true});
    void execute(input,input.type==="RESUME_STUDIO").finally(()=>{active=false;});
  });
})();
