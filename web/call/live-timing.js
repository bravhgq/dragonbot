'use strict';

// One report per call page. Retain only relative times, never a transcript,
// clip, companion ID, or wall-clock timestamp. No network or storage access.
window.AstraTiming=(()=>{
  const el=id=>document.getElementById(id);
  const now=()=>performance.now();
  const rows=[],packets=new Map();
  const sheet=el('timingSheet'),clock=el('clockBox'),badge=el('timingBadge');
  const copy=el('timingCopy'),hint=el('timingCopyHint'),manual=el('timingCopyText');
  const seconds=ms=>(ms/1000).toFixed(2)+' 秒';
  const labels={pause:'静音断句',asr:'语音识别',view:'等候画面',model:'模型完整回复',
    prepare:'调度与准备',tts:'定稿后等首包',whole:'定稿后等整句',relay:'传输与排队',play:'缓冲到出声'};
  const localDetails={...labels,preview:'预合成首包耗时',overlap:'其中与定稿前重叠'};
  const liveStages={collectMs:'首字到断句',queueMs:'排队等待',translateMs:'转日语等待',
    ttsMs:'本地配音',captionMs:'配音后等字幕'};
  const zhLabels={collectMs:'首字到断句',queueMs:'排队等待',ttsMs:'中文配音',playMs:'收到音频到出声',otherMs:'其他与估算误差'};
  const jaLabels={...liveStages,otherMs:'其他与估算误差'};
  let liveLabels=jaLabels;
  const arrivals=new WeakMap();
  let enabled=false,local=false,hasLiveDetails=false,ctx,watch,queued,callStart;
  function liveParts(stats,total,playMs){
    if(!stats||typeof stats!=='object'||Array.isArray(stats))return;
    // 仅复制约定的时长，缺项或异常时保留原有总延迟，避免写入字幕或其他元数据。
    const parts={};
    let sum=0;
    for(const key of Object.keys(liveStages)){
      const ms=stats[key];
      if(!Object.hasOwn(stats,key)||!Number.isSafeInteger(ms)||ms<0)return;
      parts[key]=ms;
      sum+=ms;
    }
    // 接听页的收包与播放都用浏览器时钟，避免电脑和手机系统时间不同造成偏差。
    if(liveLabels===zhLabels&&Number.isSafeInteger(playMs)&&playMs>=0){
      parts.playMs=playMs;
      sum+=playMs;
    }
    // 麦克风终点由浏览器估算，片段可能在终点之前开始处理。
    if(sum<=total)parts.otherMs=total-sum;
    return parts;
  }
  function distribution(){
    const times=rows.map(r=>r.total).sort((a,b)=>a-b),n=times.length;
    if(!n)return [];
    const median=(times[Math.floor((n-1)/2)]+times[Math.floor(n/2)])/2;
    const text=[n+' 轮','平均 '+seconds(times.reduce((a,b)=>a+b,0)/n),'中位 '+seconds(median)];
    if(n>=10)text.push('P90 '+seconds(times[Math.ceil(n*.9)-1]));
    return text;
  }
  function summary(){
    const text=distribution(),n=rows.length;
    // 同一次通话可能有的轮次不看图。按全部轮次分摊，避免一次长等待盖过常见瓶颈。
    if(local&&n>=3){
      const [key,ms]=Object.keys(labels).map(k=>[k,rows.reduce((sum,r)=>sum+(r[k]??0),0)/n])
        .sort((a,b)=>b[1]-a[1])[0];
      if(ms>0)text.push('平均耗时最长的是'+labels[key]+'（每轮 '+seconds(ms)+'）');
    }
    el('timingSummary').textContent=n?text.join('　'):enabled?'等她回答第一句…':'没有可统计的回复';
    el('timingSave').hidden=!n;
    if(copy)copy.hidden=!n;
  }
  function report(){
    // 只汇总固定的时长字段，不读取页面文案、消息或逐轮时间点。缺测与实测零耗时分开。
    const lines=[local?'本地识别':'GPT-Live 估算',distribution().join(' · ')];
    if(!local&&!hasLiveDetails)return lines.join('\n');
    lines.push(local?'分段均值（缺项不计）':'首个出声片段均值（缺项不计，可能重叠）');
    for(const [key,name] of Object.entries(local?localDetails:liveLabels)){
      let sum=0,count=0;
      for(const row of rows){
        const ms=row[key];
        if(Number.isFinite(ms)&&ms>=0){sum+=ms;count++;}
      }
      if(!count)continue;
      if(key==='preview')lines.push('预合成明细（不重复相加）');
      lines.push(name+' '+Math.round(sum/count)+' ms（'+count+' 轮）');
    }
    return lines.join('\n');
  }
  let copyAttempt=0;
  function resetCopy(){
    copyAttempt++;
    copy.disabled=false;hint.textContent='';
    manual.hidden=true;manual.value='';
  }
  async function copyReport(){
    if(!rows.length||copy.disabled)return;
    resetCopy();
    const attempt=copyAttempt,text=report(),n=rows.length;
    copy.disabled=true;
    try{
      await navigator.clipboard.writeText(text);
    }catch{
      // QQ 内置浏览器可能没有剪贴板权限。保留点击时的快照，避免新回复打断选区。
      if(attempt!==copyAttempt)return;
      hint.textContent='请长按下方摘要，选择复制';
      manual.value=text;manual.hidden=false;
      manual.focus?.();manual.select?.();
      // 浏览器全选后会滚到末行，保留选区并让用户先看见轮数和总延迟。
      manual.scrollTop=0;
      return;
    }finally{
      if(attempt===copyAttempt)copy.disabled=false;
    }
    if(attempt!==copyAttempt)return;
    hint.textContent='已复制 '+n+' 轮计时摘要';
    hint.scrollIntoView?.({block:'nearest'});
  }
  function save(){
    const fields=local?localDetails:hasLiveDetails?liveLabels:{};
    const keys=Object.keys(fields);
    const header=['轮次','接通后开口时间 (ms)','回复延迟 (ms)',...keys.map(k=>fields[k]+' (ms)')];
    const data=rows.map((r,i)=>[i+1,r.at,r.total,...keys.map(k=>r[k])].join(','));
    const a=document.createElement('a');
    a.href=URL.createObjectURL(new Blob(['\ufeff'+[header.join(','),...data].join('\r\n')],{type:'text/csv;charset=utf-8'}));
    a.download='DragonBot-'+(local?'回复计时':'Live延迟估算')+'.csv';
    a.click();setTimeout(()=>URL.revokeObjectURL(a.href),30000);
  }
  function add(row){
    rows.push(row);
    badge.textContent='回复 '+seconds(row.total);
    const fields=local?localDetails:row.collectMs!==undefined?liveLabels:null;
    const item=document.createElement(fields?'details':'div'),title=document.createElement(fields?'summary':'span');
    title.textContent='第 '+rows.length+' 轮';
    const time=document.createElement('b');
    time.textContent=seconds(row.total);
    title.append(time);item.append(title);
    if(!local&&fields&&!hasLiveDetails){
      hasLiveDetails=true;
      el('timingNote').textContent='GPT-Live 根据转写和音量估算总延迟，抢话、噪声或后台限速会影响精度。'+
        '明细只计本轮首个出声片段。'+(liveLabels===zhLabels?'中文流式配音计到首个音频包，整句配音计到合成完成。':'')+
        '多个片段可能重叠，分项合计超过总延迟时留空差额。'+
        '差额含其他环节和估算误差，无法拆分网络与模型耗时。仅在本页保留数据，关闭后清空。';
    }
    if(fields){
      item.open=rows.length===1||!sheet.open;
      if(!sheet.open&&el('timingList').firstElementChild)el('timingList').firstElementChild.open=false;
      for(const [key,name] of Object.entries(fields)){
        if(row[key]===undefined)continue;
        const line=document.createElement('div'),ms=document.createElement('span');
        ms.textContent=row[key]+' ms';line.textContent=name;line.append(ms);item.append(line);
      }
    }
    el('timingList').prepend(item);
    summary();
  }
  function cancel(){
    if(!queued)return;
    const {timer,due,row}=queued;
    clearTimeout(timer);queued=null;
    if(now()>=due)add(row);
  }
  function record(due,from,parts={}){
    if(!(due>=from))return;
    const row={at:Math.round(due-callStart),total:Math.round(due-from),...parts};
    if(due<=now())return add(row);
    // If a clip is interrupted during its silent lead-in, it never answered.
    cancel();
    const submit=()=>{
      if(ctx?.state!=='running'){queued=null;return;}
      if(now()<due){queued.timer=setTimeout(submit,Math.max(1,due-now()));return;}
      queued=null;add(row);
    };
    queued={timer:setTimeout(submit,due-now()),row,due};
  }
  // Use the playback device's timeline when available. Do not add output
  // latency twice. The fallback is an estimate from the scheduled start.
  function playback(start){
    const position=ctx.getOutputTimestamp?.();
    const at=now(),delta=(start-ctx.currentTime)*1000;
    if(position?.performanceTime>0&&position.contextTime>0){
      const stamp=position.performanceTime+(start-position.contextTime)*1000;
      if(stamp>=at-10&&stamp<at+delta+2000)return Math.max(at,stamp);
    }
    return at+Math.max(0,delta)+1000*((ctx.baseLatency||0)+(ctx.outputLatency||0));
  }
  // The first packet can contain padding or be wholly silent. Check the
  // already-decoded buffer in 5 ms windows, and count only the first hit.
  function onset(buffer){
    const wave=buffer.getChannelData(0),step=Math.max(1,Math.round(buffer.sampleRate*.005));
    for(let i=0;i<wave.length;i+=step){
      const end=Math.min(wave.length,i+step);
      let power=0;
      for(let j=i;j<end;j++)power+=wave[j]*wave[j];
      if(power>(end-i)*.00001)return i/buffer.sampleRate;
    }
    return null;
  }
  function boundary(seq,pause,end){
    if(!enabled||!local)return;
    packets.set(seq,{pause,end});
    // Noise, failed requests and superseded utterances never have a clip.
    if(packets.size>16)packets.delete(packets.keys().next().value);
  }
  function arrived(seq){
    const packet=packets.get(seq);
    if(packet)packet.received??=now();
  }
  function received(m){
    if(enabled&&!local&&liveLabels===zhLabels&&!arrivals.has(m))arrivals.set(m,now());
  }
  function scheduled(m,start,buf){
    if(!enabled||m.topic||m.end<0)return;
    const stats=m.timing,p=packets.get(stats?.seq);
    if(local?!p||p.received==null:!watch?.waiting())return;
    const offset=onset(buf);
    if(offset==null)return;
    const due=playback(start+offset);
    if(!local)return watch.answer(due,m.liveTiming,Math.round(due-arrivals.get(m)));
    packets.delete(stats.seq);
    // Subtract elapsed intervals only. Browser and host need not share clocks.
    const ms=n=>Math.max(0,Math.round(n));
    const parts={pause:p.pause,asr:ms(stats.asrMs),
      prepare:ms(stats.hostMs-stats.asrMs-(stats.viewMs??0)-(stats.modelMs??0)-stats.ttsMs),
      [m.type==='pcm'?'tts':'whole']:ms(stats.ttsMs),
      relay:ms(p.received-p.end-stats.hostMs),play:ms(due-p.received)};
    if((m.type==='pcm'||m.type==='speak')&&Number.isFinite(stats.previewMs)&&Number.isFinite(stats.overlapMs)&&
       stats.overlapMs>=0&&stats.overlapMs<=stats.previewMs&&stats.previewMs<=stats.hostMs){
      parts.preview=ms(stats.previewMs);parts.overlap=ms(stats.overlapMs);
    }
    if(stats.viewMs!=null)parts.view=ms(stats.viewMs);
    if(stats.modelMs!=null)parts.model=ms(stats.modelMs);
    record(due,p.end-p.pause,parts);
  }

  // Live does not expose its internal recognition or generation boundaries.
  // Corroborate mic activity with an input transcript, even with captions off.
  function liveMeter(stream,speaker){
    const mic=window.AstraLevel(ctx,stream);
    let output,remote,micHits=0,lastMic=-Infinity,heard=-Infinity,lastTick=now(),loud=false;
    function clear(){lastMic=heard=-Infinity;micHits=0;}
    function waiting(){
      return Number.isFinite(lastMic)&&Math.abs(heard-lastMic)<4000&&now()-lastMic<30000;
    }
    function answer(at,stats,playMs){
      if(waiting()&&at>=lastMic)record(at,lastMic,liveParts(stats,Math.round(at-lastMic),playMs));
      clear();
    }
    const timer=setInterval(()=>{
      const t=now();
      if(t-lastTick>250)clear();
      lastTick=t;
      if(remote!==speaker.srcObject){
        output?.close();remote=speaker.srcObject;output=window.AstraLevel(ctx,remote);
        loud=false;
      }
      const talking=!speaker.paused&&!speaker.muted&&output?.audible();
      micHits=mic?.audible()?micHits+1:0;
      if(micHits>=2)lastMic=t;
      if(talking&&!loud)answer(t);
      loud=!!talking;
    },32);
    return {answer,waiting,clear,heard(){heard=now();},close(){clearInterval(timer);mic?.close();output?.close();}};
  }
  function begin(audio,isLocal,stream,speaker,selection){
    enabled=true;local=isLocal;ctx=audio;callStart=now();
    liveLabels=selection==='zh'?zhLabels:jaLabels;
    localDetails.preview=selection==='ja'?'预合成整句耗时':'预合成首包耗时';
    if(!local)watch=liveMeter(stream,speaker);
    clock.disabled=false;clock.setAttribute('aria-haspopup','dialog');
    clock.title='查看性能计时';
    badge.hidden=false;badge.textContent='性能计时';
    el('timingNote').textContent=(local?
      '从说完到预计出声。模型计完整请求，配音只计定稿后仍需等待的部分。预合成耗时和重叠时间单列，不重复相加。传输与排队为两端差值。':
      'GPT-Live 估算说完到出声的总延迟，中文和日语配音可查看分段耗时。抢话、噪声或后台限速可能造成漏计或误差。')+
      ' 仅在本页保留计时数据，关闭后清空。';
    summary();
  }
  function finish(){
    if(!enabled)return;
    cancel();enabled=false;watch?.close();watch=ctx=null;packets.clear();
    el('timingReport').hidden=false;
    summary();
  }
  clock.onclick=el('timingReport').onclick=()=>sheet.showModal();
  el('timingClose').onclick=()=>sheet.close();
  el('timingSave').onclick=save;
  if(copy){copy.onclick=copyReport;sheet.onclose=resetCopy;}
  return {begin,finish,boundary,arrived,received,scheduled,cancel,get enabled(){return enabled;},
    transcript(){watch?.heard();},aside(){watch?.clear();},
    converted(start){if(watch?.waiting())watch.answer(playback(start));}};
})();
