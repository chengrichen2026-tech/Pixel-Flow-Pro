// @ts-check
(() => {
  const provider = location.hostname === "jimeng.jianying.com" ? "jimeng" : "midjourney";
  const jm = provider === "jimeng";
  const all = (selector, root = document) => Array.from(root.querySelectorAll(selector));
  const visible = e => e && e.getClientRects().length && getComputedStyle(e).visibility !== "hidden";
  const find = (selector, root = document) => all(selector, root).find(visible);
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const normalize = text => String(text ?? "").replace(/[\s\u200b]+/g,"").toLowerCase();
  const rootSelector = '[data-testid="dreamina.generator"][data-generator-type="image"]';
  const jobLinks = () => all('a[href^="/jobs/"]');
  const jobId = link => link.pathname.split("/")[2];
  const jmRows = () => all("[data-generated-record-key]");
  const rowId = row => row.dataset.generatedRecordKey;
  let active = false;

  function checkErrors() {
    const notice = all('[role="alert"],[role="dialog"],.lv-message,.lv-notification').filter(visible)
      .map(node => node.innerText).join(" ");
    if (/安全验证|请完成验证|verify you are human|captcha/i.test(notice)) throw Error("请先在网页完成验证");
    if (/请先登录|登录后使用|sign in to|log in to/i.test(notice)) throw Error("请先在浏览器登录生图平台");
    if (/积分不足|次数已用完|额度不足|out of fast hours|subscription required|purchase a plan/i.test(notice)) throw Error("网页生图额度不足或需要订阅");
    if (/上传失败|无法上传|upload failed|invalid parameter|banned prompt|moderation alert/i.test(notice)) throw Error("网站拒绝了参考图或提示词，请检查网页提示");
  }

  // DOM changes wake hidden tabs before their throttled timer ticks.
  function pageChange(ms) {
    if (!document.hidden || !document.body) return sleep(ms);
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
    const submit=await waitFor(()=>find('button[data-testid="dreamina.generator.submit"]:not(:disabled)',root),"即梦生成按钮未就绪");
    const count=Number(find('[aria-label^="选择生成数量"]',root)?.ariaLabel?.match(/\d+/)?.[0] || 1);
    return {count,send:()=>{
      if (!submit.isConnected || submit.disabled || !editor.isConnected || !normalize(editor.textContent).includes(normalize(input.prompt))) throw Error("即梦输入栏或提示词发生变化，未提交");
      if (previews().length!==input.images.length) throw Error("即梦附件数不一致，未提交");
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
    await waitFor(()=>find('button[aria-label^="Attachments"]')&&(jobLinks().length||/You've reached the end|Start creating|No images yet/i.test(document.body.innerText)),"请登录 Midjourney，打开 Create 页面",30000);
    const editor=await waitFor(()=>find('textarea#desktop_input_bar,textarea[aria-label=Prompt]'),"未找到 Midjourney 输入栏");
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
      const previews=()=>mjPreviews(dialog);
      checkDraft();
      if (previews().length) await clearMjReferences(dialog);
      if (input.images.length) {
        await status("uploading","上传 Midjourney 参考图");
        if (previews().length || hasAttachments()) throw Error("Midjourney 附件发生变化，未提交");
        const file=dialog.querySelector('input[type=file][accept*="image"]');
        if (!file) throw Error("未找到 Midjourney 上传入口");
        file.files=filesFor(input.images).files;
        file.dispatchEvent(new Event("change",{bubbles:true}));
        await waitFor(()=>previews().length===input.images.length&&previews().every(i=>i.complete&&i.naturalWidth&&i.src.startsWith("https://")),"Midjourney 参考图上传不完整，未发送",45000);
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

  function recordFor(input) {
    const known=new Set(input.baseline);
    if (jm) {
      const rows=jmRows().filter(e=>!known.has(rowId(e)) &&
        (input.recordId ? input.recordId===rowId(e) : matchesPrompt(e.textContent,input.prompt)));
      if (rows.length>1) throw Error("即梦存在多条同名记录，请到网页核对，未自动认领");
      if (!rows.length) return;
      const row=rows[0];
      if (/生成失败|审核未通过|未通过审核|生成异常/.test(row.innerText)) throw Error("即梦生成失败，请检查平台记录");
      const images=all('[data-generated-record-body] [class*="image-record-item"] img',row);
      return {id:rowId(row),images,url:location.href};
    }
    const links=jobLinks().filter(link=>!known.has(jobId(link)) &&
      (input.recordId ? jobId(link)===input.recordId : matchesPrompt(link.ariaLabel||link.querySelector("img")?.alt||"",input.prompt)));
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

  async function jimengDetail(image, src) {
    // The detail viewer uses its own signed URL. Accept only the same underlying asset.
    if (!image || !image.isConnected || find('[role=dialog]')) return src;
    const assetKey=url=>new URL(url).pathname.split("~")[0];
    const key=assetKey(src);
    try {
      image.click();
      const detail=await waitFor(()=>all('[role=dialog] img').find(candidate=>
        candidate.complete && candidate.naturalWidth>image.naturalWidth &&
        /^https:\/\/p\d+-dreamina-sign\.byteimg\.com\/tos-/.test(candidate.src) &&
        assetKey(candidate.src)===key),"未取得更高分辨率",4200);
      return detail.src;
    } catch { return src; }
  }

  async function execute(input,resume) {
    const address={projectId:input.projectId,taskId:input.taskId,browserProvider:provider,studioRun:input.studioRun};
    let conversationUrl;
    const send=async body=>{
      const reply=await chrome.runtime.sendMessage({...address,baseline:input.baseline,recordId:input.recordId,expectedCount:input.expectedCount,conversationUrl,...body});
      if (!reply?.accepted) throw Error(reply?.error||"任务已失效");
    };
    const status=(status,detail)=>send({type:"TASK_STATUS",status,detail});
    try {
      if (!input.prompt?.trim()) throw Error("请先填写生图提示词");
      if (!resume) {
        const prepared=await (jm ? prepareJimeng : prepareMidjourney)(input,status);
        input.expectedCount=prepared.count;
        input.baseline=jm ? jmRows().map(rowId) : [...new Set(jobLinks().map(jobId))];
        // Persist the observation state before the click. A navigation must never trigger a second click.
        await status("generating","等待网页生成记录");
        input.submittedAt=Date.now();
        prepared.send();
      }
      let last="", stableSince=0;
      const end=input.startedAt+19*60_000;
      while (Date.now()<end) {
        checkErrors();
        const record=recordFor(input);
        if (!record && !input.recordId && Date.now()-(input.submittedAt??input.startedAt)>160000) {
          throw Error("未识别到新生成记录，请检查网页，未自动重复发送");
        }
        if (record) {
          conversationUrl=record.url;
          if (!input.recordId) {
            input.recordId=record.id;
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
            const images=record.images.filter(i=>i?.complete && Math.min(i.naturalWidth,i.naturalHeight)>=256 &&
              /^https:\/\/p\d+-dreamina-sign\.byteimg\.com\/tos-/.test(i.currentSrc||i.src));
            const sources=[...new Set(images.map(i=>i.currentSrc||i.src))];
            const signature=sources.join("|");
            if (signature!==last) {last=signature;stableSince=Date.now();}
            if (sources.length>=input.expectedCount && Date.now()-stableSince>=600) {
              if (sources.length===1) sources[0]=await jimengDetail(images[0],sources[0]);
              await send({type:"STUDIO_READY",sources});
              return;
            }
          }
        }
        await pageChange(650);
      }
      throw Error("等待生图超时，请检查网页记录，未自动重发");
    } catch (error) {
      await send({type:"TASK_ERROR",reason:"studio_error",recovery:true,detail:error instanceof Error?error.message:String(error)}).catch(()=>{});
    }
  }

  chrome.runtime.onMessage.addListener((input,_sender,reply)=>{
    if (input.type==="CHECK_STUDIO") {reply({provider,active});return;}
    if (!["EXECUTE_STUDIO","RESUME_STUDIO"].includes(input.type) || input.browserProvider!==provider) return;
    if (active || !input.studioRun) {reply({accepted:false});return;}
    active=true;
    reply({accepted:true});
    void execute(input,input.type==="RESUME_STUDIO").finally(()=>{active=false;});
  });
})();
