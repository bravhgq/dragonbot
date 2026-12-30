import {webcrypto,randomBytes} from 'node:crypto';
import {sensitive,restorable} from '../memory/memory.mjs';
import {speechGate} from './live-interruption.mjs';
import {sessionBudget,topicPolicy} from './call-options.mjs';
import {maxPcm} from './local-asr.mjs';
import {networkFailure} from '../subscription/network.mjs';
import {measureVoiceRequests} from '../chat/provider.mjs';
const {subtle}=webcrypto;
const enc=new TextEncoder();
const curve={name:'ECDH',namedCurve:'P-256'};
const algorithm={name:'AES-GCM',length:256};
const id=()=>randomBytes(12).toString('hex');
const faceTone=tone=>['quiet','warm','tease','bright','soft'].includes(tone)?{tone}:{};
const validText=(s,max)=>typeof s==='string'&&s.trim().length>0&&s.length<=max&&
  !/[\x00-\x1f<>\[\]\\]|https?:|trycloudflare\.com|data:(?:audio|image)/i.test(s)&&!sensitive(s);
const validTurn=t=>validText(t?.user,1300)&&validText(t?.assistant,1050)&&restorable(t,'call');

// 本地转写给出整句。保留「你怎么看」「看电影」等普通聊天的语音快路径。
function asksView(question){
  const text=question.replace(/[\s，。！？、,.?!]/gu,'');
  // 「怎么看我」也可以是请人评价穿搭、手势等可见细节，避免把抽象建议一并当作看图。
  if(/(?:怎么|如何)看我(?:今天|现在|刚才)?(?:[比摆做穿戴换]的?|的)?(?:这[身套个件种款]?)?(?:穿搭|打扮|衣服|造型|发型|妆容|手势|姿势|表情)/u.test(text))return true;
  // 日语读字用当前状态。回忆或起草邮件无需取图，明确指定画面时仍可读出邮件内容。
  if(/(?:何|なん)(?:て|と)書(?:いて(?:ある|あります|いる|います|る)|かれて(?:いる|います|る))/u.test(text)&&
    (!/メール|メッセージ|手紙|返信/u.test(text)||/画面|写真|画像|ここ|そこ|[左右][上下]/u.test(text)))return true;
  return /屏幕|镜头|画面|摄像头|视频里|照片里|共享窗口|读屏|拍到|[左右][上下]角/u.test(text)||
    /看(?:见|到|清|得[见到清]|不[见到清])|能看吗|看一下|看一看|帮我看看|你看这|(?<!怎么|如何)看我|看看我|给你看|猜猜这/u.test(text)||
    /手[里上]|[拿举穿戴]着|我(?:在[干做](?:啥|什么)|穿的|戴的)|[这那](?:个?是(?:什么|啥|谁|几)|个叫|上面|里面|边有|个呢|个怎么样|个好看|个字)/u.test(text)||
    /(?:写|显示)的?(?:是)?(?:什么|啥)|(?:什么|哪种)颜色|几[个根]手指|比的?是?几|camera|onscreen|canyousee|lookatthis|holding/iu.test(text)||
    // 指示词、读字、数手指等短问句也需要画面，避免把「何色が好き」当成看图。
    /見え|映っ|見て|(?:何|なん)本の?指|指[はがを]?(?:何|なん)本/u.test(text)||
    /(?:これ|それ|あれ|ここ|そこ|[左右][上下])(?:って|には|[はに])?(?:何|なに|なん)(?:色|本|だ|です|なの|かな|がある|$)/u.test(text);
}

// Only send the failing step and a fixed category to the browser. A local
// speaker deadline must never be interpreted as a failed network request.
export function speechIssue(error){
  return error?.code==='speech_timeout'||error?.name==='TimeoutError'?'voice-timeout':'voice';
}
function replyIssue(error){
  if(error?.code==='call_format'||error?.subscription==='format')return 'reply-format';
  if(['login','quota','model','timeout','connection','missing','unsupported','context'].includes(error?.subscription))
    return 'subscription-'+error.subscription;
  const issue=networkFailure(error)||(error?.http>=500?'service':
    ({400:'request',401:'access',402:'balance',403:'access',404:'model',422:'request',429:error?.quota?'balance':'rate'})[error?.http]);
  return issue?'api-'+issue:'thinking';
}

// 每次通话单独协商密钥，字幕、配音、图片与麦克风片段分别封装。
// 仅给声明支持版本 1 的接听页发送二进制音频。元数据和分块边界仍在密文中，
// 旧版、非音频事件和不带样本的结束标记沿用原 JSON 通道及同一个重试游标。
function packAudio(value){
  const {sound,chunks,...info}=value;
  const stream=value.type==='pcm';
  const parts=stream?chunks:value.type==='speak'?[sound]:null;
  if(!Array.isArray(parts)||!parts.length||parts.length>300)return null;
  const raw=[];
  let size=0;
  for(const part of parts){
    if(typeof part!=='string'||!part||part.length>(stream?128000:3300000))return null;
    const bytes=Buffer.from(part,'base64');
    size+=bytes.length;
    if(!bytes.length||size>(stream?96000:2475000)||stream&&bytes.length%2)return null;
    raw.push(bytes);
  }
  if(stream)info.sizes=raw.map(part=>part.length);
  const meta=Buffer.from(JSON.stringify(info));
  if(meta.length>65535)return null;
  const length=Buffer.alloc(2);
  length.writeUInt16BE(meta.length);
  return Buffer.concat([length,meta,...raw]);
}

export async function exchange(peer){
  if(typeof peer!=='string'||!/^[a-zA-Z0-9+/]{87}=$/.test(peer))throw new Error('invalid public key');
  const theirs=await subtle.importKey('raw',Buffer.from(peer,'base64'),curve,false,[]);
  const ours=await subtle.generateKey(curve,false,['deriveKey']);
  const aes=await subtle.deriveKey({name:'ECDH',public:theirs},ours.privateKey,algorithm,false,['encrypt','decrypt']);
  const publicKey=Buffer.from(await subtle.exportKey('raw',ours.publicKey)).toString('base64');
  return {publicKey,
    async sealAudio(payload,seq){
      if(!Number.isSafeInteger(seq)||seq<1||seq>0xffffffff)return null;
      const data=packAudio(payload);
      if(!data)return null;
      // 外层只含 4 字节游标、12 字节随机 IV 和认证密文。用途、版本和游标绑定到同一包。
      const prefix=Buffer.alloc(4),iv=randomBytes(12);
      prefix.writeUInt32BE(seq);
      const additionalData=enc.encode('reply-audio-v1:'+seq);
      const bytes=await subtle.encrypt({name:'AES-GCM',iv,additionalData},aes,data);
      return Buffer.concat([prefix,iv,Buffer.from(bytes)]);
    },
    async seal(payload,tag){
      const iv=randomBytes(12);
      const box=await subtle.encrypt({name:'AES-GCM',iv,additionalData:enc.encode(tag)},aes,enc.encode(JSON.stringify(payload)));
      return {iv:iv.toString('base64'),box:Buffer.from(box).toString('base64')};
    },
    async openAudio(packet,tag){
      if(typeof packet?.iv!=='string'||packet.iv.length!==16||typeof packet.box!=='string'||
         packet.box.length>4*Math.ceil((maxPcm+16)/3))return null;
      const iv=Buffer.from(packet.iv,'base64');
      if(iv.length!==12)return null;
      const pcm=Buffer.from(await subtle.decrypt({name:'AES-GCM',iv,additionalData:enc.encode(tag)},aes,Buffer.from(packet.box,'base64')));
      return pcm.length>=3200&&pcm.length<=maxPcm&&pcm.length%2===0?pcm:null;
    },
    async openImage(packet,tag){
      if(typeof packet?.iv!=='string'||packet.iv.length!==16||typeof packet.box!=='string'||packet.box.length>220000)return null;
      const iv=Buffer.from(packet.iv,'base64');
      if(iv.length!==12)return null;
      const buf=Buffer.from(await subtle.decrypt({name:'AES-GCM',iv,additionalData:enc.encode(tag)},aes,Buffer.from(packet.box,'base64')));
      if(buf.length<128||buf.length>160000||buf[0]!==255||buf[1]!==216||buf[2]!==255||buf.at(-2)!==255||buf.at(-1)!==217)return null;
      return buf.toString('base64');
    }
  };
}

// Encrypted long polling for both local voices. Hold the current packet until
// the client confirms playback, a newer utterance supersedes it, or the call ends.
export function voiceFeed(waitMs=9500){
  const listeners=new Set();
  let seq=0,value={type:'waiting'},ended=false,base=0;
  function publish(next){
    if(ended)return;
    // One version per chunk plus a distinct end marker. A prefetched clip
    // only acquires versions when it becomes the head of the playback queue.
    if(next.type==='pcm'){
      if(next!==value)base=seq;
      seq=base+next.chunks.length+Number(!!next.duration);
    }else seq++;
    value=next;
    for(const wake of [...listeners])wake();
  }
  function snapshot(after){
    if(ended||after>=seq)return null;
    if(value.type!=='pcm')return {seq,value};
    // Keep the bounded clip until ACK, even after a successful HTTP write.
    // Retries use the same cursor. Freeze this prefix before async sealing.
    const clip=value,offset=Math.max(0,after-base);
    let to=offset,size=0;
    while(to<clip.chunks.length&&size+clip.chunks[to].length<=128000){
      size+=clip.chunks[to++].length;
    }
    const done=!!clip.duration&&to===clip.chunks.length;
    return {seq:base+to+Number(done),current:()=>value===clip,
      value:{type:'pcm',...(offset?{id:clip.header.id}:clip.header),offset,chunks:clip.chunks.slice(offset,to),done}};
  }
  function poll(after,cancel){
    if(ended||after!==seq)return Promise.resolve(snapshot(after));
    if(listeners.size>=3)throw new Error('too many reads');
    return new Promise(resolve=>{
      const finish=()=>{
        clearTimeout(timeout);listeners.delete(finish);
        cancel?.removeEventListener('abort',finish);
        resolve(snapshot(after));
      };
      const timeout=setTimeout(finish,waitMs);
      listeners.add(finish);cancel?.addEventListener('abort',finish,{once:true});
      if(cancel?.aborted)finish();
    });
  }
  function close(){
    ended=true;value=null;
    for(const wake of [...listeners])wake();
  }
  return {publish,poll,close,get type(){return value?.type;},get version(){return seq;}};
}

// The worker validates the bounded 24 kHz mono stream. A single clip owns
// both the unacknowledged prefix and any chunks rendered ahead of playback.
export async function streamPcm(voice,line,tone,signal,header,update){
  const clip={type:'pcm',header,chunks:[]};
  const {duration}=await voice.stream(line,tone,signal,chunk=>{
    if(signal.aborted)return;
    clip.chunks.push(chunk);
    update(clip);
  });
  if(signal.aborted)return;
  clip.duration=duration;
  update(clip);
}

// Live often emits ASCII punctuation even between Chinese words. Match the
// caption to the Mandarin prosody without changing decimals or digit groups.
export function mandarinLine(text){
  const line=text.trim();
  if(!/\p{Script=Han}/u.test(line))return line;
  return line.replace(/(?<!\d),|,(?!\d)/gu,'，').replaceAll('!','！').replaceAll('?','？')
    .replaceAll(';','；').replace(/([，。！？；]) +/gu,'$1')
    .replace(/(\p{Script=Han})[ \u3000]+(?=\p{Script=Han})/gu,'$1');
}

// 每轮只预合成一次。草稿完全留在本机，最终文本和语气通过校验后才允许发布。
function prepareMandarin(voice,signal){
  let draft,closed=false;
  function onVoiceDraft({out,tone,done}={}){
    if(closed||draft||signal.aborted||!faceTone(tone).tone||!validText(out,110))return;
    const line=mandarinLine(out);
    const head=done?line:line.match(/^.{4,}?[。！？]|^.{8,}?[，；]/u)?.[0];
    if(!head||!/\p{Script=Han}/u.test(head))return;
    const stop=new AbortController(),cancel=AbortSignal.any([signal,stop.signal]);
    const clip={type:'pcm',chunks:[]};
    const item=draft={head,tone,stop,clip,done,startedAt:performance.now()};
    let bytes=0;
    // 两段共用同一个 PCM 游标，合计仍须符合客户端的 24 秒和 300 块上限。
    item.push=chunk=>{
      if(cancel.aborted)return;
      bytes+=Buffer.byteLength(chunk,'base64');
      if(bytes>=24*24000*2||clip.chunks.length>=300)throw Error('speech limit');
      item.firstAt??=performance.now();
      clip.chunks.push(chunk);
      item.publish?.(clip);
    };
    item.ready=(async()=>voice.stream(head,tone,cancel,item.push))().catch(error=>{item.error=error;});
  }
  function take(line,tone){
    closed=true;
    if(!draft)return;
    // 超时会关停工作进程，再发一次只会得到 cancelled，掩盖最初的错误。
    if(draft.error&&voice.closed)throw draft.error;
    const {head,clip,stop}=draft;
    const rest=line.slice(head.length).trim();
    if(draft.error||tone!==draft.tone||!line.startsWith(head)||draft.done&&rest||
       rest&&(!validText(rest,110)||!/[\p{L}\p{N}]/u.test(rest))){
      stop.abort();return;
    }
    return async(header,update)=>{
      clip.header=header;
      draft.publish=update;
      if(clip.chunks.length)update(clip);
      const first=await draft.ready;
      if(signal.aborted)return;
      if(!first){
        if(clip.chunks.length||voice.closed)throw draft.error;
        return streamPcm(voice,line,tone,signal,header,update);
      }
      const tail=rest?await voice.stream(rest,tone,signal,draft.push):null;
      if(signal.aborted)return;
      clip.duration=first.duration+(tail?.duration??0);
      update(clip);
    };
  }
  // 只有真正采用草稿的首包才计入预合成。改稿或失败重试不能冒充节省的时间。
  function timings(finalAt){
    if(!draft?.publish||draft.firstAt==null)return {};
    return {previewMs:draft.firstAt-draft.startedAt,overlapMs:Math.min(finalAt,draft.firstAt)-draft.startedAt};
  }
  return {onVoiceDraft,take,timings};
}

// 日语整句一旦完整就能在本机配音，与模型生成中文字幕并行。
// 等最终回复通过校验后再取音频。改稿、取消或失败的预合成不参与播放和计时。
function prepareJapanese(voice,signal){
  let item,closed=false;
  function onVoiceDraft({ja,tone,done}={}){
    if(closed||item||signal.aborted||done!==true||!faceTone(tone).tone||
       !validText(ja,110)||!/[ぁ-んァ-ヿ]/u.test(ja))return;
    const stop=new AbortController(),cancel=AbortSignal.any([signal,stop.signal]);
    const job=item={line:ja.trim(),tone,stop,startedAt:performance.now()};
    job.audio=(async()=>{
      try{
        const sound=await voice.speak(job.line,tone,cancel);
        if(cancel.aborted)return;
        job.readyAt=performance.now();
        return sound;
      }catch(error){job.error=error;}
    })();
  }
  function take(line,tone){
    closed=true;
    if(!item)return;
    if(item.error&&voice.closed)throw item.error;
    if(item.line!==line||item.tone!==tone){item.stop.abort();return;}
    return async()=>{
      const sound=await item.audio;
      if(sound){item.used=true;return sound;}
      signal.throwIfAborted();
      if(item.error&&voice.closed)throw item.error;
      return voice.speak(line,tone,signal);
    };
  }
  function timings(finalAt){
    if(!item?.used)return {};
    return {previewMs:item.readyAt-item.startedAt,overlapMs:Math.min(finalAt,item.readyAt)-item.startedAt};
  }
  return {onVoiceDraft,take,timings};
}

export function conversation({voice,delegate,signal,language='ja',streaming=false,remember=false,fullContext=false,settleMs=620,frameMs=2400,waitMs=9500,now=Date.now,
  duration,topics=topicPolicy({},duration),topicContext,sight,faces,resetThread,captionModel}){
  if(!['ja','zh'].includes(language))throw new Error('unsupported language');
  const chinese=language==='zh';
  // 仅切换发往接听页的字幕。同次生成的中文仍用于校验、上下文和可选的通话记忆。
  const caption=(line,zh)=>!chinese&&captionModel==='off'?line:zh;
  const history=[],seen=new Set(),feed=voiceFeed(waitMs),gate=speechGate(language);
  // Keep the cacheable transcript separate from the pairs eligible for
  // post-call memory. A played aside has no caller turn of its own.
  const timeline=fullContext?[]:null;
  function turnContext(){
    return timeline?{history:history.slice(),callContext:topicContext,callTimeline:timeline.slice()}:
      {history:history.slice(-6)};
  }
  const {publish,poll}=feed;
  let begun=false,ended=false;
  let timer,turn,revision=0,fragments=[],utterance=0,committedEnd=-1,latestEnd=-1;
  let camera=0,screen=false,highest=0,frameJob,capture,staged,received=0,windowAt=Date.now(),turns=0;
  // Only the phone can offer a quiet moment. Never pair an unsolicited line
  // with a fabricated user turn or reuse its camera frame for a real question.
  let topic=null,unanswered='',previousTopic='',quietUntil=0,nextTopic=0,checks=0;
  let streak=0,ordinaryAt=0,sceneAt=0;
  const recentRemarks=[];
  const maxTurns=sessionBudget(125,duration);
  // The phone measures playback locally. Allow for its acknowledgement
  // reaching us slightly later, without accepting immediate follow-ups.
  const resetQuiet=()=>{quietUntil=now()+topics.quietMs-500;};
  function clearFrame(){
    clearTimeout(capture?.ttl);
    frameJob?.resolve(null);frameJob=null;capture=null;
  }
  function discard(continuation=false){
    revision++;turn?.abort();turn=null;
    clearTimeout(topic?.timer);topic=null;
    clearTimeout(timer);
    if(!continuation)clearFrame();
    staged=null;
  }
  function stop(){
    if(ended)return;
    ended=true;discard();gate.clear();feed.close();fragments=[];seen.clear();
    if(timeline)timeline.length=0;
    if(!remember)history.length=0;
    voice.close();
  }
  signal.addEventListener('abort',stop,{once:true});
  if(signal.aborted)stop();
  function resume(){
    if(!remember)return [];
    return history.filter(validTurn).map(p=>({...p}));
  }
  // 只释放这段音频。确认丢失时按跳过处理，仍让排队的短问句从播放边界继续。
  function playbackDeadline(clip,duration){
    clearTimeout(timer);
    timer=setTimeout(()=>control({action:'skipped',id:clip}),duration+18000);
    timer.unref?.();
  }
  function speak(reply,header,sound){
    staged=reply;
    staged.duration=sound.duration;
    publish({type:'speak',id:reply.id,...header,...sound});
    // 主动搭话开口前沿用邀请的有效期，普通回答和问候还需等浏览器解锁声音。
    if(!topic)playbackDeadline(reply.id,sound.duration);
  }
  function start(){
    if(begun||ended)return;
    begun=true;
    if(fragments.length){plan();return;}
    const rev=revision;
    voice.ready.then(audio=>{
      if(ended||revision!==rev||fragments.length)return;
      const zh=chinese?'喂，听得见吗？我在呢。':'喂？……呵呵，等你呢。';
      const greeting={id:id(),greeting:true,line:chinese?zh:'もしもし。……ふふ、待ってたよ。'};
      speak(greeting,{end:-1,zh:caption(greeting.line,zh),...(faces?{aux:false}:{})},audio);
    }).catch(error=>{if(!ended&&revision===rev)failTurn(speechIssue(error));});
  }
  function listen(e){
    if(ended||typeof e.delta!=='string'||!e.delta||!Number.isFinite(e.start_ms)||
      !Number.isFinite(e.end_ms)||e.end_ms<e.start_ms||e.end_ms<committedEnd)return;
    const marker=e.event_id||[e.start_ms,e.end_ms,e.delta].join('/');
    if(seen.has(marker))return;
    seen.add(marker);if(seen.size>1400)seen.delete(seen.values().next().value);
    const next=gate.push(e,{busy:!!(staged||turn),draft:!!turn&&(!staged||!!topic&&!staged.started),voiceText:staged?.line});
    if(next)acceptSpeech(next);
  }
  function acceptSpeech(e){
    if(!fragments.length&&!/[\p{N}\p{L}]/u.test(e.delta))return;
    // Preserve the last aside for the reply, but restore normal pacing.
    streak=0;ordinaryAt=0;sceneAt=0;
    resetQuiet();
    // A delayed final word can cross the silence threshold while the
    // previous frame is in flight. Cancel the draft, keep just that still.
    const samePhrase=!!(!topic&&capture&&capture.version===camera&&Date.now()-capture.at<1300&&
      e.end_ms-capture.end<=1400&&e.start_ms-latestEnd<900);
    discard(samePhrase);
    latestEnd=Math.max(latestEnd,e.end_ms);
    // Local recognition sends whole phrases. A pause may cancel an answer
    // without committing the question. Keep its caption until shift().
    if(sight&&!fragments.length)utterance++;
    fragments.push({at:e.start_ms,text:e.delta.slice(0,1500),measure:sight?e.measure:null});fragments=fragments.slice(-240);
    sight?.speech('user',e.delta);
    const recent=words();
    if(capture&&(!validText(recent,1300)||recent.startsWith('/')))clearFrame();
    if(sight){
      const refresh=camera&&!sight.recent&&validText(recent,1300)&&!recent.startsWith('/')&&asksView(recent);
      publish({type:'listening',utterance,heard:recent.slice(-1300).toWellFormed(),delta:e.delta,end:latestEnd,
        ...(refresh?{inspect:camera,frameMs}:{})});
    }
    else if(feed.type!=='listening'&&!frameJob)publish({type:'listening',heard:recent.slice(-110),end:latestEnd});
    if(begun)plan();
  }
  function words(){
    return fragments.slice().sort((a,b)=>a.at-b.at).map(p=>p.text).join('').trim();
  }
  function plan(){
    clearTimeout(timer);
    const t=words();
    const delay=settleMs<100?settleMs:/[，,、…]$|(?:我想|就是|然后|那个|还有|因为|等一下)$/.test(t)?1400:
      /[。？！?!]$/.test(t)?Math.max(480,settleMs-190):settleMs;
    timer=setTimeout(()=>void respond(revision),delay);
  }
  function requestFrame(){
    if(!camera)return null;
    if(capture?.version===camera)return capture.promise;
    const snap=capture={version:camera,at:Date.now(),end:latestEnd};
    snap.ttl=setTimeout(()=>{if(capture===snap)clearFrame();},Math.max(2500,frameMs+50));
    snap.promise=new Promise(resolve=>{
      const ticket=id(),version=camera;
      const job=frameJob={ticket,version,resolve:img=>{
        clearTimeout(job.timeout);
        if(frameJob===job)frameJob=null;
        resolve(img);
      }};
      job.timeout=setTimeout(()=>job.resolve(null),frameMs);
      publish({type:'frame',ticket,version,...(topic?{topic:topic.id}:{})});
    });
    return snap.promise;
  }
  // 本地识别与订阅通话共用加密快照，切换来源或超时后不再使用旧描述。
  async function visual(job,asked){
    if(!camera)return {frame:null};
    if(!sight)return {frame:await requestFrame()};
    const version=camera;
    const scene=(asked||sight.pending)&&sight.freshScene?await sight.freshScene(job.signal,frameMs):
      sight.pending?'':sight.latest??sight.scene;
    if(camera!==version||!sight.visible||sight.version!==version)return {};
    return {subscriptionView:scene||(asked?'当前画面暂未看清。':'')};
  }
  function shift(){
    clearFrame();
    committedEnd=Math.max(committedEnd,latestEnd);fragments=[];
  }
  function failTurn(kind){
    // No playback acknowledgement will arrive. Release the draft now so a
    // short answer is not mistaken for an interruption of an ongoing reply.
    discard();shift();gate.clear();resetQuiet();
    publish({type:'error',kind});
    const failed=feed.version;
    timer=setTimeout(()=>{
      if(!ended&&feed.version===failed&&feed.type==='error')publish({type:'idle'});
    },4500);
    timer.unref?.();
  }
  function dropTopic(){
    if(!topic)return;
    discard();publish({type:'idle'});resetQuiet();
  }
  function offerTopic(d){
    // The revision also advances when video *stops*. An old audio cue must
    // never reopen after a camera -> voice round trip or bypass scene pacing.
    const audioOnly=d.audioOnly===true;
    if(!begun||highest!==d.version||audioOnly!==(camera===0)||(audioOnly&&d.scene===true)||
        typeof d.id!=='string'||!/^[a-f0-9]{48}$/.test(d.id))return false;
    if(topic?.id===d.id)return true;
    const t=now(),scene=d.scene===true;
    // An early check can skip only the unanswered delay. Never skip the
    // user's quiet period, minimum interval, cooldown or total budget.
    if(d.after!==feed.version||turn||staged||fragments.length||t<quietUntil||
        t<nextTopic||checks>=topics.limit||feed.type!=='idle')return false;
    if(t<ordinaryAt){
      if(!scene||t<sceneAt)return false;
      sceneAt=t+topics.sceneGapMs;
    }else if(streak)ordinaryAt=t+topics.retryMs[streak-1];
    checks++;nextTopic=t+topics.intervalMs;
    clearFrame();
    const job=turn=new AbortController();
    const slot=topic={id:d.id,timer:setTimeout(()=>{if(topic===slot)dropTopic();},14000)};
    const alive=()=>!ended&&topic===slot&&highest===d.version&&!job.signal.aborted;
    void (async()=>{
      const view=audioOnly?{frame:null}:await visual(job,false);
      if(!alive()||(!audioOnly&&!view.frame&&!view.subscriptionView))return;
      clearFrame();
      const result=await delegate({proactive:true,hybrid:true,language,...turnContext(),scene,unanswered:streak>0,
        audioOnly,topicIdeas:topics.ideas===true,topicContext:scene?undefined:topicContext,previousTopic,...view,screen,signal:job.signal,alive});
      if(!alive()||!validText(result?.out,100)||result.searchQuery)return;
      const line=chinese?mandarinLine(result.out):result.ja;
      if(!validText(line,95)||!(chinese?/[\p{L}\p{N}]/u:/[ぁ-んァ-ヿ]/u).test(line))return;
      const zh=chinese?line:result.out.trim();
      if(recentRemarks.some(r=>r.zh===zh||r.line===line.trim())||streak&&/[?？]/u.test(line+zh))return;
      const clip=id();
      faces?.decide('output',line.trim(),clip,job.signal);
      const sound=await voice.speak(line.trim(),result.tone,job.signal);
      if(!alive())return;
      const aside={id:clip,line:line.trim(),topic:slot.id,zh,started:false};
      speak(aside,{topic:slot.id,end:latestEnd,zh:caption(aside.line,zh),...faceTone(result.tone)},sound);
    })().catch(()=>{}).finally(()=>{
      // Poor visibility, a deliberate pass and a failed optional lookup are
      // all silence. Never show them as an error in the middle of a call.
      if(alive()&&!staged)dropTopic();
    });
    return true;
  }
  async function respond(rev){
    if(ended||rev!==revision||!begun)return;
    const question=words();
    if(!question||!/[\p{L}\p{N}]/u.test(question)){shift();publish({type:'idle'});return;}
    const job=turn=new AbortController();
    const alive=()=>!ended&&revision===rev&&!job.signal.aborted;
    if(Date.now()-windowAt>60000){windowAt=Date.now();received=0;}
    if(++received>14||++turns>maxTurns){failTurn('pace');return;}
    let stage='thinking';
    try{
      const measure=fragments.at(-1)?.measure;
      const stats=measure?{seq:measure.seq,asrMs:measure.asrMs}:null;
      const safe=validText(question,1300)&&!question.startsWith('/');
      if(safe)faces?.decide('input',question,'',job.signal);
      const needsView=safe&&camera&&(!sight||asksView(question));
      const waitView=stats&&needsView?performance.now():null;
      const view=needsView?await visual(job,true):{frame:null};
      if(!alive())return;
      if(waitView!==null)stats.viewMs=performance.now()-waitView;
      publish({type:stage});
      const draft=!sight?null:chinese&&streaming?prepareMandarin(voice,job.signal):
        !chinese&&!streaming?prepareJapanese(voice,job.signal):null;
      const answer=()=>delegate({question,...turnContext(),hybrid:true,language,signal:job.signal,...view,screen:!!(view.frame||view.subscriptionView)&&screen,
        ...(!timeline&&unanswered?{opener:unanswered}:{}),...(draft?{onVoiceDraft:draft.onVoiceDraft}:{}),alive});
      const result=safe?await (stats?measureVoiceRequests(stats,answer):answer()):
        {ja:'その話は、ここだけの秘密にしておこう。',out:'这件事，就当作我们之间的秘密吧。',tone:'soft'};
      if(!alive())return;
      const line=chinese?result?.out:result?.ja;
      if(!validText(line,110)||!(chinese?/[\p{L}\p{N}]/u:/[ぁ-んァ-ヿ]/u).test(line)||
         !validText(result?.out,240)){failTurn('reply-format');return;}
      const spoken=chinese?mandarinLine(line):line.trim();
      stage='voice';
      const prepared=draft?.take(spoken,result.tone);
      const clip=id();
      faces?.decide('output',spoken,clip,job.signal);
      if(!prepared||!streaming)publish({type:'rendering'});
      const zh=chinese?spoken:result.out.trim();
      const reply={id:clip,line:spoken,pair:safe?{user:question,assistant:zh}:null,started:false};
      const header={id:clip,end:latestEnd,zh:caption(spoken,zh),...faceTone(result.tone)};
      // Carry measurements on the authenticated audio header. Intermediate
      // status updates can be coalesced by long polling. Never send clock origins.
      const synthesis=stats?performance.now():0;
      function markAudio(){
        if(!stats||header.timing)return;
        const first=performance.now();
        header.timing={...stats,...draft?.timings(synthesis),ttsMs:first-synthesis,hostMs:first-measure.at};
      }
      if(streaming){
        const update=pcm=>{
          if(!alive())return;
          markAudio();
          staged=reply;
          reply.pcm=pcm;
          publish(pcm);
          if(pcm.duration)playbackDeadline(clip,pcm.duration);
        };
        if(prepared)await prepared(header,update);
        else await streamPcm(voice,spoken,result.tone,job.signal,header,update);
      }else{
        const sound=prepared?await prepared():await voice.speak(spoken,result.tone,job.signal);
        if(!alive())return;
        markAudio();
        speak(reply,header,sound);
      }
    }catch(error){
      if(!alive())return;
      failTurn(stage==='voice'?speechIssue(error):replyIssue(error));
    }
  }
  function control(d){
    if(ended)return false;
    if(d.action==='topic')return offerTopic(d);
    if(d.action==='skipTopic'){
      if(!topic||topic.id!==d.id||d.version!==highest)return false;
      dropTopic();return true;
    }
    if(d.action==='camera'&&sight&&(d.version>=1000000||!sight.setView(d)))return false;
    if(d.action==='camera'&&highest>0&&d.version===highest&&d.on===!!camera)return screen===(d.on&&d.screen===true);
    if(d.action==='camera'&&Number.isSafeInteger(d.version)&&d.version>highest&&d.version<1000000&&typeof d.on==='boolean'){
      dropTopic();resetQuiet();
      clearFrame();highest=d.version;camera=d.on?highest:0;screen=d.on&&d.screen===true;
      const inflight=!!turn&&!staged&&fragments.length>0;
      if(inflight){discard();publish({type:'listening'});plan();}
      // A new capture version is a different visual source, even when
      // the first frame happens to have the same description.
      resetThread?.();
      return true;
    }
    if(!staged||d.id!==staged.id)return false;
    if(d.action==='began'){
      if(staged.started)return true;
      faces?.cancel('input');
      clearTimeout(topic?.timer);
      if(!staged.pcm)playbackDeadline(staged.id,staged.duration);
      if(!staged.greeting)shift();
      staged.started=true;return true;
    }
    if(d.action==='played'||d.action==='skipped'){
      if(staged.pcm&&d.action==='played'&&(!staged.started||!staged.pcm.duration))return false;
      clearTimeout(timer);
      if(d.action==='skipped')turn?.abort();
      faces?.cancel('output');
      resetQuiet();
      if(topic){
        if(staged.started&&d.action==='played'){
          previousTopic=unanswered=staged.zh;
          timeline?.push({assistant:staged.zh});
          recentRemarks.push({zh:staged.zh,line:staged.line});
          if(recentRemarks.length>4)recentRemarks.shift();
          streak=Math.min(streak+1,topics.retryMs.length);
          // The browser measures from playback end. Allow for the same
          // slight acknowledgement delay as the normal quiet period.
          ordinaryAt=now()+topics.retryMs[streak-1]-500;
          nextTopic=Math.max(nextTopic,now()+topics.cooldownMs);
        }
        clearTimeout(topic.timer);topic=null;
      }else if(d.action==='played'&&staged.pair)unanswered='';
      if(d.action==='played'&&(!sight||staged.started)&&staged.pair&&validTurn(staged.pair)){
        history.push(staged.pair);
        timeline?.push(staged.pair);
        if(!timeline&&!remember&&history.length>6)history.shift();
      }
      if(!staged.greeting)shift();
      if(d.action==='played')gate.rememberVoice(staged.line);
      if(sight&&staged.started&&d.action==='played'&&!staged.greeting)sight.speech('assistant',staged.line);
      staged=null;turn=null;
      const follow=gate.atBoundary();
      if(follow)acceptSpeech(follow);
      else publish({type:'idle'});
      return true;
    }
    return false;
  }
  async function image(d,box){
    const pending=frameJob;
    if(!pending||ended||d.version!==camera||d.ticket!==pending.ticket||d.version!==pending.version||pending.busy)return false;
    pending.busy=true;
    let picture=null;
    try{if(d.packet)picture=await box.openImage(d.packet,'frame:'+d.ticket);}catch{}
    if(frameJob!==pending||ended||camera!==d.version)return false;
    pending.resolve(picture);return true;
  }
  return {start,listen,control,image,poll,resume,stop,get version(){return feed.version;}};
}
