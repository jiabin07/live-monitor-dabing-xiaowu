"use strict";
const $ = id => document.getElementById(id);
const key = location.hash.slice(1) || sessionStorage.getItem("desk-key") || "";
sessionStorage.setItem("desk-key",key);
history.replaceState(null,"",location.pathname);
const names = {dy:"抖音",ks:"快手"};
const labels = {online:"在线人数",likes:"点赞",views:"累计观看"};
const drafts = {dy:"", ks:""};
const dataDrafts = {dy:"",ks:""};
const captures = {};
const pending = new Set();
let tab = "dy", rooms = {}, output = "", toastTimer, historyOpen = false;
const absoluteTime = () => Math.round(performance.timeOrigin + performance.now());
const sleep = ms => new Promise(resolve=>setTimeout(resolve,ms));
function formatTime(ms) {
  const s = Math.max(0,Math.floor(ms/1000));
  return [Math.floor(s/3600),Math.floor(s/60)%60,s%60].map(n=>String(n).padStart(2,"0")).join(":");
}
function notify(text, error=false) {
  clearTimeout(toastTimer);
  const el = $("message"); el.classList.toggle("err",error); el.hidden=false; el.textContent=text;
  toastTimer=setTimeout(()=>{el.hidden=true;},error?13000:7000);
}
async function api(route,body={}) {
  const res = await fetch("/api/"+route,{method:"POST", headers:{"X-Desk-Key":key,"Content-Type":"application/json"},body:JSON.stringify(body)});
  if(res.status===403) throw Error("连接已失效，请关闭本窗口并重新打开「场记直播录制台」。");
  const json=await res.json();
  if(!res.ok) throw Error(json.error || "本地录制台暂时无法响应。");
  return json;
}
function icon(name) {
  const el = document.createElementNS("http://www.w3.org/2000/svg","svg");
  const use = document.createElementNS(el.namespaceURI,"use");
  use.setAttribute("href","#i-"+name); el.append(use); return el;
}
function el(tag,cls,text) {
  const n=document.createElement(tag); if(cls)n.className=cls; if(text!=null)n.textContent=text; return n;
}
for(const [k,name] of Object.entries(labels)){
  const row=el("div","metric"), value=el("strong","missing","—"), pick=el("button","icon-btn");
  value.id="value-"+k; pick.title="点选"+name; pick.setAttribute("aria-label",pick.title); pick.dataset.pick=k; pick.append(icon("target"));
  row.append(el("span","metric-name",name),value,pick); $("metrics").append(row);
}
async function refresh() {
  const s=await api("state"); rooms=s.rooms; output=s.output; render();
}
function render() {
  const r=rooms[tab]||{}, c=captures[tab], busy=pending.has(tab), running=Boolean(c?.rec && c.folder), stopping=c?.ending;
  for(const b of document.querySelectorAll("[data-platform]")){
    const selected=b.dataset.platform===tab; b.classList.toggle("selected",selected);
    b.setAttribute("aria-pressed",String(selected)); b.classList.toggle("busy",Boolean(captures[b.dataset.platform]?.rec));
  }
  $("status").textContent=stopping?"正在保存":running?"录制中":r.ready?(r.playing?"直播播放中":"直播页已连接"):"待录制";
  $("status").className="status "+(running?"live":r.ready?"ready":"");
  $("openRoom").disabled=$("url").disabled=Boolean(c)||busy;
  $("focusRoom").hidden=!r.opened;
  $("dataForm").hidden=!!r.dataPage; $("dataActions").hidden=!r.dataPage;
  $("connectData").disabled=!r.opened;
  $("dataDetails").querySelector("summary").textContent=r.dataPage?(r.dataReady?"已接入主播数据页":"主播数据页连接中"):"接入主播数据页";
  $("sourceHint").textContent=r.error || (r.feedback?"平台提示「"+r.feedback+"」。请在直播间恢复播放后再录制。":"") || (r.muted?"播放器已静音。请在直播间打开声音，以录入直播音频。":"") || (r.ready?(r.playing?(r.title || "直播正在播放"):"请在直播间确认画面和声音正常，再回到这里开始录制。"):r.opened?"页面载入中。请在打开的窗口进入直播间。":"留空可从平台首页进入直播间。");
  $("sourceHint").title=r.url||"";
  $("record").disabled=!!(stopping || busy || (!c && (!r.ready || r.feedback)) || (c && !c.folder));
  $("record").classList.toggle("stop",running); $("recordLabel").textContent=stopping?"正在保存":running?"停止并保存":c?"等待共享":"开始录制";
  $("screenID").textContent=names[tab]; $("monitorState").textContent=running?"画面与标签页音频":r.feedback?"等待恢复播放":r.ready?"可开始录制":"等待信号";
  $("emptyTitle").textContent=r.ready?"直播页已连接":"等待直播间";
  $("emptyText").textContent=r.ready?"点击「开始录制」，选择直播标签页并共享音频":"打开直播间并播放，再开始录制";
  const stream=c?.stream || null;
  if($("preview").srcObject!==stream) $("preview").srcObject=stream;
  $("preview").hidden=!stream; $("emptyScreen").hidden=!!stream;
  $("timer").textContent=formatTime(c?.start?(c.end||absoluteTime())-c.start:0);
  for(const k of Object.keys(labels)){
    const v=r.values?.[k]; const n=$("value-"+k); n.textContent=v || "—"; n.className=v?"":"missing";
  }
  for(const b of document.querySelectorAll("[data-pick],#pickChat")) b.disabled=!r.ready;
  $("chatState").textContent=r.chatMatched?"已识别弹幕":r.ready?"等待新弹幕 · 可手动点选":"等待直播间";
  $("savedCount").textContent="已录 "+(r.count||0)+" 条";
  const rows=(r.latest||[]).filter(e=>!c?.start || e.time>=c.start).slice(-25);
  const chat=$("chat"), signature=tab+"|"+(c?.start||0)+"|"+rows.map(e=>e.time+e.author+e.text).join("|");
  if(chat.dataset.signature!==signature){
    const atBottom=chat.scrollHeight-chat.scrollTop-chat.clientHeight<12 || !chat.children.length;
    chat.replaceChildren(); chat.dataset.signature=signature;
    if(!rows.length){const empty=el("div","chat-empty"); empty.append(icon("chat"),el("span","","新弹幕将在这里显示")); chat.append(empty);}
    for(const e of rows){
      const row=el("div","chat-row");
      const t=c?.start?formatTime(e.time-c.start):new Date(e.time).toLocaleTimeString("zh-CN",{hour12:false});
      row.append(el("time","",t),el("b","",e.author),document.createTextNode(e.text)); chat.append(row);
    }
    if(atBottom)chat.scrollTop=chat.scrollHeight;
  }
  $("outputPath").textContent=output;
}
for(const b of document.querySelectorAll("[data-platform]")) b.onclick=()=>{
  drafts[tab]=$("url").value; dataDrafts[tab]=$("dataUrl").value; tab=b.dataset.platform; $("dataUrl").value=dataDrafts[tab]; $("url").value=drafts[tab]; render();
};
$("openForm").onsubmit=async e=>{
  e.preventDefault(); const platform=tab; if(pending.has(platform))return;
  pending.add(platform); render();
  try {await api("open",{platform,url:$("url").value}); await refresh();}
  catch(err){notify(err.message,true);}
  finally{pending.delete(platform); render();}
};
function action(route,body) {api(route,body).catch(e=>notify(e.message,true));}
$("dataForm").onsubmit=async e=>{
  e.preventDefault();
  try{await api("data",{platform:tab,url:$("dataUrl").value}); await refresh();}
  catch(e){notify(e.message,true);}
};
$("dropData").onclick=()=>action("drop-data",{platform:tab});
$("showData").onclick=()=>action("show-data",{platform:tab});
$("focusRoom").onclick=()=>action("focus",{platform:tab});
for(const b of document.querySelectorAll("[data-pick],#pickChat")) b.onclick=()=>action("pick",{platform:tab,key:b.dataset.pick||"chat"});
$("folder").onclick=$("outputPath").onclick=()=>action("reveal",{});

function getRecorder(stream){
  const formats=['video/mp4;codecs=avc3.42E02A,mp4a.40.2','video/mp4;codecs=avc3,opus','video/webm;codecs=vp9,opus','video/webm;codecs=vp8,opus'];
  for(const mimeType of formats){
    if(!MediaRecorder.isTypeSupported(mimeType))continue;
    try{return new MediaRecorder(stream,{mimeType,videoBitsPerSecond:5000000,audioBitsPerSecond:128000,videoKeyFrameIntervalDuration:1000});}catch{}
  }
  throw Error("当前 Chrome 没有可用的音视频编码器，请更新 Chrome。");
}
async function upload(c, blob) {
  await c.started;
  for(let pos=0;pos<blob.size;pos+=4*1024*1024){
    const part=blob.slice(pos,pos+4*1024*1024);
    let lastError;
    for(let attempt=0;attempt<3;attempt++){
      try{
        const res=await fetch("/api/chunk",{method:"POST",headers:{"X-Desk-Key":key,"X-Platform":c.platform,
          "X-Folder":encodeURIComponent(c.folder),"X-Sequence":String(c.seq)},body:part});
        if(!res.ok)throw Error((await res.json()).error || "录像写入失败");
        lastError=null; break;
      }catch(e){lastError=e;if(attempt<2)await sleep(300*(attempt+1));}
    }
    if(lastError)throw lastError;
    c.seq++;
  }
}
function stop(c,reason) {
  if(!c || c.ending)return;
  if(reason)c.error=reason;
  c.end=absoluteTime(); c.ending=true;
  if(c.folder)api("cut",{platform:c.platform,folder:c.folder,end:c.end}).catch(()=>{});
  if(c.rec?.state && c.rec.state!=="inactive") c.rec.stop();
  render();
}
async function finalize(c) {
  c.ending=true; c.end ||= absoluteTime();
  for(const track of c.stream.getTracks())track.stop();
  try{
    await c.started; await c.writes;
    await api("stop",{platform:c.platform, folder:c.folder,end:c.end,complete:!c.error && c.seq>0});
    if(c.error || !c.seq)notify(c.error || "没有收到视频片段，请检查直播播放状态。",true);
    else notify(names[c.platform]+"录像、弹幕和数据已保存到录制文件夹。");
  }catch(e){notify("保存遇到问题。"+e.message,true);}
  finally{delete captures[c.platform]; await refresh().catch(()=>{}); if(historyOpen)showHistory();}
}
async function start(platform) {
  const r=rooms[platform]; if(!r?.ready || captures[platform])return;
  const c={platform,seq:0,writes:Promise.resolve(),pendingBytes:0,folder:null};
  captures[platform]=c; render();
  try{
    // Called directly in the user's click, preserving transient activation.
    c.stream=await navigator.mediaDevices.getDisplayMedia({
      video:{displaySurface:"browser",width:{max:1920},height:{max:1080},frameRate:{ideal:30,max:30}},audio:{suppressLocalAudioPlayback:false},
      selfBrowserSurface:"exclude",surfaceSwitching:"exclude",systemAudio:"exclude"
    });
    const video=c.stream.getVideoTracks()[0];
    if(video?.getCaptureHandle?.()?.handle!==r.handle)
      throw Error("请选择「Chrome 标签页」里由录制台打开的"+names[platform]+"直播间，然后重新开始录制。");
    video.addEventListener("capturehandlechange",()=>{
      if(c.folder && video.getCaptureHandle()?.handle!==r.handle)stop(c,"共享标签页已离开当前直播间，已停止录制。");
    });
    if(!c.stream.getAudioTracks().length)throw Error("请重新选择直播标签页，并勾选「同时共享标签页音频」。");
    c.rec=getRecorder(c.stream);
    c.rec.ondataavailable=({data})=>{
      if(!data.size || c.writeFailed)return;
      c.pendingBytes+=data.size;
      c.writes=c.writes.then(()=>c.writeFailed?null:upload(c,data)).catch(e=>{
        c.writeFailed=true; c.error="录像写入失败，已保留写入的片段。"+e.message; stop(c,c.error);
      }).finally(()=>{c.pendingBytes-=data.size;});
      if(c.pendingBytes>72*1024*1024)stop(c,"磁盘写入速度不足，已停止并保存。");
    };
    c.rec.onstop=()=>finalize(c);
    c.rec.onerror=e=>stop(c,"编码中断。"+(e.error?.message||"已保留写入的片段。"));
    video.addEventListener("ended",()=>stop(c),{once:true});
    const audioTrack=c.stream.getAudioTracks()[0];
    audioTrack.addEventListener("ended",()=>stop(c,"标签页音频共享已结束，已停止录制。"),{once:true});
    c.start=absoluteTime(); c.rec.start(1000);
    c.started=api("start",{platform,handle:r.handle,start:c.start,ext:c.rec.mimeType.includes("mp4")?"mp4":"webm"}).then(result=>{c.folder=result.folder;});
    await c.started;
    render();
  }catch(e){
    if(c.rec?.state==="recording"){c.rec.onstop=null;c.rec.ondataavailable=null;c.rec.stop();}
    c.stream?.getTracks().forEach(t=>t.stop()); delete captures[platform];
    notify(e.name==="NotAllowedError"?"未取得标签页共享。可再次点击「开始录制」选择直播间。":e.message,true);render();
  }
}
$("record").onclick=()=>{const c=captures[tab]; if(c)stop(c);else start(tab);};
async function showHistory() {
  historyOpen=true; $("historyView").hidden=false; $("deskView").hidden=true;
  $("deskTab").classList.remove("active"); $("historyTab").classList.add("active");
  try{
    const {rows}=await api("history"), list=$("historyList"); list.replaceChildren();
    if(!rows.length) list.append(el("div","history-empty","还没有录制记录。完成录制后，可在这里打开场次文件夹。"));
    for(const entry of rows){
      const m=entry.info,row=el("div","history-row"), description=el("div");
      description.append(el("strong","",m["平台"]+" · "+(m["标题"]||"直播间")),el("small","",
        m["开始时间"].slice(0,19).replace("T"," ")+"　"+m["状态"]+(m["时长_ms"]!=null?"　"+formatTime(m["时长_ms"])+"　"+m["弹幕条数"]+" 条弹幕":"")));
      const button=el("button","outline","打开文件夹");button.onclick=()=>action("reveal",{folder:entry.folder});row.append(description,button);list.append(row);
    }
  }catch(e){notify(e.message,true);}
}
$("historyTab").onclick=showHistory;
$("deskTab").onclick=()=>{historyOpen=false;$("historyView").hidden=true;$("deskView").hidden=false;$("deskTab").classList.add("active");$("historyTab").classList.remove("active");};
window.addEventListener("beforeunload",e=>{if(Object.keys(captures).length){e.preventDefault();e.returnValue="录制中";}});
(async function poll(){
  try{await refresh();
    for(const c of Object.values(captures)){const r=rooms[c.platform];if(c.rec && c.folder && (!r?.opened || r?.error?.includes("写入")))stop(c,r?.error);}
  }catch(e){$("status").textContent="连接中断";if(!Object.keys(rooms).length)notify(e.message,true);}
  setTimeout(poll,750);
})();
