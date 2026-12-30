import test from 'node:test';
import assert from 'node:assert/strict';
import {webcrypto,randomBytes} from 'node:crypto';
import {setTimeout as wait,setImmediate as flush} from 'node:timers/promises';
import {EventEmitter} from 'node:events';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {conversation,exchange} from '../../src/calls/live-hybrid.mjs';
import {subscriptionSight} from '../../src/subscription/voice.mjs';
import {liveSession,listenSession,connectLive} from '../../src/calls/live-model.mjs';
import {validOffer,createCalls} from '../../src/calls/live.mjs';
import {createDialogue} from '../../src/chat/dialogue.mjs';
import {initial} from '../../src/memory/memory.mjs';
import {answer,model} from '../../src/chat/model.mjs';

const {subtle}=webcrypto,enc=new TextEncoder(),curve={name:'ECDH',namedCurve:'P-256'};
const base='v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=fingerprint:sha-256 F1:02\r\na=ice-ufrag:uFrG\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n';
const offer=base+'m=video 9 UDP/TLS/RTP/SAVPF 96\r\na=sendonly\r\na=rtpmap:96 H264/90000\r\n';
const text={ja:'赤だよ。',out:'是红色的。',tone:'tease'};
const audio={sound:'ZmFrZQ==',duration:1200,fmt:'mp3'};
const fragment=(n,delta)=>({type:'session.input_transcript.delta',event_id:'e'+n,delta,start_ms:n*200,end_ms:n*200+180});
const token=()=>randomBytes(24).toString('hex');
const player=readFileSync(new URL('../../web/call/live-client.js',import.meta.url),'utf8');
const readPacket=runInNewContext(player.slice(player.indexOf('async function readAudioPacket('),
  player.indexOf('async function pollLocal('))+'\nreadAudioPacket',{TextDecoder,Uint8Array,crypto:webcrypto,aad:s=>enc.encode(s)});
async function phone(){
  const client=await subtle.generateKey(curve,false,['deriveKey']);
  const pub=Buffer.from(await subtle.exportKey('raw',client.publicKey)).toString('base64');
  let aes;
  return {pub,async pair(key){
    const theirs=await subtle.importKey('raw',Buffer.from(key,'base64'),curve,false,[]);
    aes=await subtle.deriveKey({name:'ECDH',public:theirs},client.privateKey,{name:'AES-GCM',length:256},false,['encrypt','decrypt']);
  },async read(p,tag){
    const raw=await subtle.decrypt({name:'AES-GCM',iv:Buffer.from(p.iv,'base64'),additionalData:enc.encode(tag)},aes,Buffer.from(p.box,'base64'));
    return JSON.parse(Buffer.from(raw).toString('utf8'));
  },readAudio:(bytes,after=0)=>readPacket(bytes,after,aes),async pack(buf,tag){
    const iv=randomBytes(12),box=await subtle.encrypt({name:'AES-GCM',iv,additionalData:enc.encode(tag)},aes,buf);
    return {iv:iv.toString('base64'),box:Buffer.from(box).toString('base64')};
  }};
}
function setup(t,overrides={}){
  const ac=new AbortController(),input=[],spoken=[];
  let closed=0;
  const voice={ready:Promise.resolve(audio),async speak(ja,tone,signal){spoken.push({ja,tone,signal});return audio;},close(){closed++}};
  const c=conversation({voice,signal:ac.signal,delegate:async msg=>{input.push(msg);return text;},
    settleMs:8,frameMs:85,waitMs:400,remember:true,...overrides});
  t.after(()=>ac.abort());
  async function next(type){
    let n=-1;
    for(let i=0;i<9;i++){
      const snapshot=await c.poll(n);
      if(!snapshot)break;
      const {seq,value}=snapshot;n=seq;
      if(value.type===type)return value;
    }
    assert.fail('no '+type);
  }
  return {ac,input,spoken,c,next,get closed(){return closed}};
}
const confirm=(c,id)=>{assert.ok(c.control({action:'began',id}));assert.ok(c.control({action:'played',id}));};

function draftCall(t,delegate,stream){
  const lines=[];
  const voice={ready:Promise.resolve(audio),close(){},async stream(line,tone,signal,push){
    lines.push({line,tone,signal});
    return stream(line,push);
  }};
  return {...setup(t,{voice,delegate,sight:{speech(){}},streaming:true,language:'zh'}),lines};
}
test('本地预合成先缓存首句，最终校验后两段音频共用一条字幕和一份播放确认',async t=>{
  const first='我也想出去走走。',tail='去海边吗？',tone='warm';
  const model=Promise.withResolvers(),draft=Promise.withResolvers(),rest=Promise.withResolvers();
  const {c,next,lines}=draftCall(t,async({onVoiceDraft})=>{
    onVoiceDraft({out:'我也想',tone});
    onVoiceDraft({out:first,tone});
    onVoiceDraft({out:first+tail,tone,done:true});
    draft.resolve();
    return model.promise;
  },async(line,push)=>{
    if(line===tail)await rest.promise;
    push(line===first?'AAE=':'AgM=');return {duration:340};
  });
  c.start();confirm(c,(await next('speak')).id);
  c.listen(fragment(1,'想出门吗？'));await draft.promise;await flush();
  assert.deepEqual(lines.map(v=>v.line),[first]);
  assert.equal((await c.poll(-1)).value.type,'thinking');
  model.resolve({out:first+tail,tone});
  const pcm=await next('pcm');
  assert.equal(pcm.zh,first+tail);assert.deepEqual(pcm.chunks,['AAE=']);assert(!pcm.done);
  assert(c.control({action:'began',id:pcm.id}));
  assert(!c.control({action:'played',id:pcm.id}));
  const cursor=c.version;
  rest.resolve();await flush();
  const {value:end}=await c.poll(cursor);
  assert.equal(end.id,pcm.id);assert.equal(end.offset,1);assert.deepEqual(end.chunks,['AgM=']);assert(end.done);
  assert.deepEqual(lines.map(v=>v.line),[first,tail]);
  assert(c.control({action:'played',id:pcm.id}));
  assert.deepEqual(c.resume(),[{user:'想出门吗？',assistant:first+tail}]);
});
test('已采用的预合成单列真实首包和重叠时间，定稿后的等待不重复计算',async t=>{
  let now=0;
  t.mock.method(performance,'now',()=>now);
  for(const early of [true,false]){
    const tone='warm',out='一起出去走走。';
    const pending=Promise.withResolvers();
    const {c,next}=draftCall(t,async({onVoiceDraft})=>{
      now=300;
      onVoiceDraft({out,tone,done:true});
      now=600;
      return {out,tone};
    },async(line,push)=>{
      if(!early)await pending.promise;
      now=early?500:800;
      push('AAE=');return {duration:320};
    });
    c.start();confirm(c,(await next('speak')).id);
    now=100;
    c.listen({...fragment(1,'晚上做什么？'),measure:{seq:1,at:0,asrMs:100}});
    if(!early){
      await next('thinking');await flush();
      pending.resolve();
    }
    const {timing}=await next('pcm');
    assert.equal(timing.previewMs,early?200:500);
    assert.equal(timing.overlapMs,early?200:300);
    assert.equal(timing.ttsMs,early?0:200);
    assert.equal(timing.hostMs,early?600:800);
    c.stop();
  }
});
test('改稿、语气变化或预合成出错后仅播完整通过校验的回复',async t=>{
  for(const reason of ['text','tone','error','changedTail']){
    const out='海边风很大。',tone='soft';
    let calls=0;
    const {c,next,lines}=draftCall(t,async({onVoiceDraft})=>{
      onVoiceDraft({out:reason==='text'?'一起出发吧。':reason==='changedTail'?'海边':out,tone:reason==='tone'?'warm':tone,done:true});
      await flush();
      return {out,tone};
    },async(_line,push)=>{
      push(++calls===1?'AAE=':'AgM=');
      if(reason==='error'&&calls===1)throw Error('draft');
      return {duration:300};
    });
    c.start();confirm(c,(await next('speak')).id);
    c.listen(fragment(1,'风大吗？'));
    const pcm=await next('pcm');
    assert.equal(lines.length,2);assert(lines[0].signal.aborted);
    assert.deepEqual(pcm.chunks,['AgM=']);assert.equal(pcm.zh,out);assert.equal(pcm.tone,tone);
  }
});
test('预合成不播放未通过校验的台词，挂断、改口和无效回复都会撤回草稿',async t=>{
  for(const why of ['abort','revise','reject']){
    const draft=Promise.withResolvers(),model=Promise.withResolvers();
    const {c,next,lines,ac}=draftCall(t,async({onVoiceDraft})=>{
      onVoiceDraft({out:'我来念一下。',tone:'warm',done:true});
      draft.resolve();
      return model.promise;
    },async(_line,push)=>{push('AAE=');return {duration:340};});
    c.start();confirm(c,(await next('speak')).id);
    c.listen(fragment(1,'这里是什么？'));await draft.promise;
    if(why==='abort')ac.abort();
    if(why==='revise')c.listen(fragment(2,'等等我说错了。'));
    model.resolve({out:'我来念一下。<无效>',tone:'warm'});await flush();
    assert(lines[0].signal.aborted);assert.deepEqual(c.resume(),[]);
    if(why==='reject')assert.equal((await c.poll(-1)).value.kind,'reply-format');
    ac.abort();
  }
});

test('中日预合成超时关停后保留原错误，不对已关闭的配音进程重发',async t=>{
  for(const language of ['ja','zh'])for(const early of [true,false]){
    const pending=Promise.withResolvers(),ready=Promise.withResolvers();
    let calls=0;
    async function render(){
      calls++;await pending.promise;
      voice.closed=true;
      throw Object.assign(Error('timeout'),{code:'speech_timeout'});
    }
    const voice={ready:Promise.resolve(audio),speak:render,stream:render,close(){}};
    const {c,next}=setup(t,{sight:{speech(){}},language,voice,streaming:language==='zh',
      delegate:async({onVoiceDraft})=>{
        onVoiceDraft({...text,done:true});
        if(early){pending.resolve();await flush();}
        ready.resolve();return text;
      }});
    c.start();confirm(c,(await next('speak')).id);
    c.listen(fragment(1,'和我练习一下吧。'));
    await ready.promise;await flush();
    pending.resolve();
    assert.equal((await next('error')).kind,'voice-timeout');
    assert.equal(calls,1);assert.deepEqual(c.resume(),[]);
    c.stop();
  }
});

test('日语整句预合成与中文字幕生成重叠，字幕定稿前不播放，播完才记录中文记忆',async t=>{
  let now=0;
  t.mock.method(performance,'now',()=>now);
  for(const early of [true,false]){
    const model=Promise.withResolvers(),draft=Promise.withResolvers(),synth=Promise.withResolvers();
    const lines=[];
    const {c,next}=setup(t,{sight:{speech(){}},delegate:async({onVoiceDraft})=>{
      now=300;
      onVoiceDraft({...text,done:false});
      onVoiceDraft({ja:'暂时没有假名',tone:'soft',done:true});
      onVoiceDraft({...text,done:true});onVoiceDraft({...text,done:true});
      draft.resolve();
      return model.promise;
    },voice:{ready:Promise.resolve(audio),close(){},speak(line,tone){
      lines.push({line,tone});return synth.promise;
    }}});
    c.start();confirm(c,(await next('speak')).id);
    now=100;
    c.listen({...fragment(1,'说说你喜欢的颜色'),measure:{seq:1,at:0,asrMs:100}});
    await draft.promise;assert.deepEqual(lines,[{line:text.ja,tone:text.tone}]);
    if(early){now=500;synth.resolve(audio);await flush();}
    assert.equal((await c.poll(-1)).value.type,'thinking');
    assert.deepEqual(c.resume(),[]);
    now=600;model.resolve(text);await flush();
    if(!early){now=800;synth.resolve(audio);}
    const answer=await next('speak');
    assert.equal(lines.length,1);assert.equal(answer.zh,text.out);
    assert.equal(answer.timing.previewMs,early?200:500);
    assert.equal(answer.timing.overlapMs,early?200:300);
    assert.equal(answer.timing.ttsMs,early?0:200);
    assert.deepEqual(c.resume(),[]);
    confirm(c,answer.id);
    assert.deepEqual(c.resume(),[{user:'说说你喜欢的颜色',assistant:text.out}]);
    c.stop();
  }
});
test('日语预合成改稿、失败或语气变化均回到最终版本，拒绝和挂断均不播放',async t=>{
  for(const why of ['rewrite','tone','failure','invalid','hangup']){
    const lines=[],model=Promise.withResolvers(),draft=Promise.withResolvers();
    const {c,next,ac}=setup(t,{sight:{speech(){}},delegate:async({onVoiceDraft})=>{
      onVoiceDraft({ja:why==='rewrite'?'青だよ。':text.ja,tone:why==='tone'?'bright':text.tone,done:true});
      draft.resolve();
      return model.promise;
    },voice:{ready:Promise.resolve(audio),close(){},async speak(line,tone,signal){
      lines.push({line,tone,signal});
      if(why==='failure'&&lines.length===1)throw Error('synthesis');
      return {...audio,sound:lines.length===1?'bad':audio.sound};
    }}});
    c.start();confirm(c,(await next('speak')).id);
    c.listen({...fragment(1,'和我练习日语吧'),measure:{seq:1,at:performance.now(),asrMs:0}});
    await draft.promise;
    if(why==='hangup')ac.abort();
    model.resolve(why==='invalid'?{...text,out:'<无效>'}:text);await flush();
    if(why==='hangup'||why==='invalid'){
      assert.equal(lines.length,1);
      if(why==='invalid')assert.equal((await c.poll(-1)).value.kind,'reply-format');
    }else{
      const answer=await next('speak');
      assert.equal(answer.sound,audio.sound);assert.equal(lines.length,2);
      assert.equal(answer.timing.previewMs,undefined);
      assert.equal(lines[1].line,text.ja);assert.equal(lines[1].tone,text.tone);
    }
    if(why!=='failure')assert.ok(lines[0].signal.aborted);
    assert.deepEqual(c.resume(),[]);
    c.stop();
  }
});

test('普通聊天不等正在识别的旧图，画面提问只使用新图或未看清提示',async t=>{
  let clock=0;
  const ctrl=new AbortController(),slow=Promise.withResolvers();
  const sight=subscriptionSight({append:async()=>{},signal:ctrl.signal,now:()=>clock,describe:async jpeg=>{
    if(jpeg==='old')return slow.promise;
    if(jpeg==='fail')throw Error('frame');
    return jpeg;
  }});
  t.after(()=>ctrl.abort());
  const {c,next,input}=setup(t,{sight,frameMs:90});
  const snap=jpeg=>sight.frame({version:1,ticket:token()},{openImage:async()=>jpeg});
  c.start();confirm(c,(await next('speak')).id);
  assert(c.control({action:'camera',version:1,on:true,screen:true}));
  const pending=snap('old');await flush();clock+=3600;
  for(const [index,line] of ['今晚能看电影吗？','这个建议你怎么看？'].entries()){
    c.listen(fragment(index+1,line));
    assert.equal((await next('listening')).inspect,undefined);
    confirm(c,(await next('speak')).id);
    assert(!input.at(-1).subscriptionView&&!input.at(-1).screen);
  }
  c.listen(fragment(3,'屏幕上显示了什么？'));
  assert.equal((await next('listening')).inspect,1);
  await wait(15);slow.resolve('旧画面');await pending;
  assert.equal(input.length,2);
  await snap('最新画面');
  confirm(c,(await next('speak')).id);
  assert.equal(input.at(-1).subscriptionView,'最新画面');assert(input.at(-1).screen);
  c.listen(fragment(4,'右上角写的什么？'));assert.equal((await next('listening')).inspect,undefined);
  confirm(c,(await next('speak')).id);assert.equal(input.at(-1).subscriptionView,'最新画面');
  clock+=4000;
  c.listen(fragment(5,'你看到什么？'));await wait(15);assert(!await snap('fail'));
  confirm(c,(await next('speak')).id);assert.match(input.at(-1).subscriptionView,/未看清/);
  clock+=4000;
  c.listen(fragment(6,'我拿着什么？'));
  confirm(c,(await next('speak')).id);assert.match(input.at(-1).subscriptionView,/未看清/);
  assert.equal(input.length,6);
});

for(const [name,visual,ordinary] of [
  ['中日混合通话识别日语看图、读字与手势提问，普通意见和偏好问题不带画面',
    ['これ何色？','これ何？','それは何ですか？','右上に何て書いてある？','今何本指を立ててる？','你看看我。'],
    ['你怎么看我的想法？','你如何看我刚才的建议？','何色が好き？','これ何時まで？']],
  ['镜头开启时区分穿搭、手势和抽象意见，区分日语读字和回忆或撰写邮件',
    ['你怎么看我这身穿搭？','你怎么看我现在比的这个手势？','你如何看我这套衣服？','你怎么看我的发型？',
      'なんて書いてあるの？','何と書かれていますか？','画面のメールに何て書いてある？'],
    ['你怎么看我这个建议？','你怎么看我把穿搭当职业的想法？','昨日のメールに何て書いたっけ？',
      'メールに何て書いたらいい？','昨日のメールに何て書いてある？']]
])test(name,async t=>{
  const ctrl=new AbortController();
  t.after(()=>ctrl.abort());
  const sight=subscriptionSight({signal:ctrl.signal,now:()=>0,append:async()=>{},describe:async()=> '蓝色手套'});
  const {c,next,input}=setup(t,{sight,language:'ja'});
  c.start();confirm(c,(await next('speak')).id);
  assert(c.control({action:'camera',on:true,version:1}));
  let n=0;
  for(const question of visual){
    c.listen(fragment(++n,question));
    if(n===1){
      assert.equal((await next('listening')).inspect,1);
      assert(await sight.frame({version:1,ticket:token()},{openImage:async()=> '图'}));
    }
    confirm(c,(await next('speak')).id);
    assert.equal(input.at(-1).subscriptionView,'蓝色手套',question);
  }
  for(const question of ordinary){
    c.listen(fragment(++n,question));
    confirm(c,(await next('speak')).id);
    assert.equal(input.at(-1).subscriptionView,undefined,question);
  }
});

test('Live 1.2 uses a microphone, data, and an optional single outgoing video track',()=>{
  for(const session of [liveSession({}),listenSession()]){
    assert.equal(session.model,'gpt-live-1.2');assert.equal(session.store,false);
  }
  assert.equal(listenSession().speech_eagerness,'low');
  assert.ok(validOffer(base));assert.ok(validOffer(offer));
  for(const sdp of [offer+'m=video 9 UDP/TLS/RTP/SAVPF 96\r\n',offer.replace('sendonly','sendrecv'),
    offer.replace('sendonly','recvonly'),offer.replace('H264','X-Test'),offer.replace('audio','file')])assert.equal(validOffer(sdp),false);
});
test('hybrid media packets are bound to one call, sequence and capture request',async()=>{
  const a=await phone(),b=await phone(),s=await exchange(a.pub);
  await a.pair(s.publicKey);await b.pair(s.publicKey);
  const payload={zh:text.out,...audio};
  const packet=await s.seal(payload,'reply:5');
  assert.deepEqual(await a.read(packet,'reply:5'),payload);
  await assert.rejects(b.read(packet,'reply:5'));await assert.rejects(a.read(packet,'reply:6'));
  const img=Buffer.concat([Buffer.from([255,216,255]),randomBytes(150),Buffer.from([255,217])]);
  const ip=await a.pack(img,'frame:c');
  assert.equal(await s.openImage(ip,'frame:c'),img.toString('base64'));
  await assert.rejects(s.openImage(ip,'frame:d'));
  assert.equal(await s.openImage(await a.pack(Buffer.from('invalid'),'frame:c'),'frame:c'),null);
  await assert.rejects(exchange('invalid'));
});

test('opted-in deep calls keep all played answers while delegation stays short',async t=>{
  const s=setup(t),{c,next,input,spoken,ac}=s;
  c.start();const hi=await next('speak');confirm(c,hi.id);
  assert.deepEqual(c.resume(),[]);
  c.listen(fragment(2,'好？'));c.listen(fragment(1,'你'));c.listen(fragment(1,'你'));
  const m=await next('speak');
  assert.equal(input[0].question,'你好？');assert.equal(input[0].frame,null);
  assert.equal(spoken[0].ja,text.ja);assert.equal(spoken[0].tone,text.tone);
  assert.equal(m.zh,text.out);assert.equal(m.ja,undefined);assert.equal(m.sound,audio.sound);
  assert.deepEqual(c.resume(),[]);
  assert.equal(c.control({action:'played',id:hi.id}),false);
  confirm(c,m.id);
  assert.deepEqual(c.resume(),[{user:'你好？',assistant:text.out}]);
  c.listen(fragment(0,'旧消息'));assert.equal((await c.poll(-1)).value.type,'idle');
  for(let i=3;i<=13;i++){
    c.listen(fragment(i,'问题'+i));confirm(c,(await next('speak')).id);
  }
  assert.equal(c.resume().length,12);assert.equal(c.resume()[0].user,'你好？');
  assert.equal(c.resume().at(-1).user,'问题13');
  assert.equal(input.at(-1).history.length,6);
  const last=c.poll(c.version);ac.abort();
  assert.equal(await last,null);assert.equal(await c.poll(-1),null);
  assert.equal(s.closed,1);assert.equal(c.resume().length,12);
});
test('full local context preserves the order of played turns and asides independently of post-call memory',async t=>{
  for(const remember of [false,true]){
    let clock=0;
    const topicContext={stamp:2,connection:remember?3:4};
    const {c,next,input,ac}=setup(t,{remember,fullContext:true,topicContext,sight:{speech(){}},now:()=>clock});
    c.start();confirm(c,(await next('speak')).id);
    const played=[];
    c.listen(fragment(1,'我想给新船'));
    c.listen(fragment(2,'起名叫月桂。'));
    confirm(c,(await next('speak')).id);
    assert.deepEqual(input[0].callTimeline,[]);
    played.push({user:'我想给新船起名叫月桂。',assistant:text.out});
    for(const [i,user] of ['帆用什么颜色？','船舷呢？','船头画只猫吧。','给猫戴个帽子？','再添个灯塔。','天快黑了。'].entries()){
      c.listen(fragment(3+i,user));confirm(c,(await next('speak')).id);
      played.push({user,assistant:text.out});
    }
    const offer=async()=>{
      clock+=60000;
      assert(c.control({action:'topic',audioOnly:true,id:token(),version:0,after:c.version}));
      return next('speak');
    };
    assert(c.control({action:'skipped',id:(await offer()).id}));
    confirm(c,(await offer()).id);
    const topic=input.at(-1);
    assert(topic.proactive);
    assert.equal(topic.callContext,topicContext);
    assert.deepEqual(topic.history,played);assert.deepEqual(topic.callTimeline,played);
    c.listen(fragment(9,'她的名字你还记得吗？'));
    confirm(c,(await next('speak')).id);
    const answer=input.at(-1);
    assert.equal(answer.opener,undefined);
    assert.equal(answer.callContext,topicContext);
    assert.deepEqual(answer.history,played);
    assert.deepEqual(answer.callTimeline,[...played,{assistant:text.out}]);
    played.push({user:answer.question,assistant:text.out});
    ac.abort();
    assert.deepEqual(c.resume(),remember?played:[]);
  }
});
test('本地日语原文字幕覆盖主动搭话，内部仍校验中文译文且不把主动搭话当成用户回复',async t=>{
  let now=0;
  const {c,next,input}=setup(t,{captionModel:'off',sight:{speech(){}},fullContext:true,now:()=>now,
    delegate:async options=>{input.push(options);return options.proactive?text:{ja:text.ja,out:''};}});
  c.start();confirm(c,(await next('speak')).id);
  now+=60000;
  assert(c.control({action:'topic',audioOnly:true,id:token(),version:0,after:c.version}));
  const aside=await next('speak');
  assert.equal(aside.zh,text.ja);confirm(c,aside.id);
  c.listen(fragment(1,'怎么看？'));
  assert.equal((await next('error')).kind,'reply-format');
  assert.deepEqual(input.at(-1).callTimeline,[{assistant:text.out}]);
  assert.deepEqual(c.resume(),[]);
});
test('保留原文的字幕偏好不影响切回中文配音',async t=>{
  const {c,next}=setup(t,{language:'zh',captionModel:'off',sight:{speech(){}}});
  c.start();const hello=await next('speak');assert.match(hello.zh,/听得见/);confirm(c,hello.id);
  c.listen(fragment(1,'什么颜色？'));
  const answer=await next('speak');assert.equal(answer.zh,text.out);confirm(c,answer.id);
  assert.deepEqual(c.resume(),[{user:'什么颜色？',assistant:text.out}]);
});
test('full local context excludes private, unstarted and interrupted speech',async t=>{
  const {c,next,input}=setup(t,{fullContext:true,sight:{speech(){}}});
  c.start();confirm(c,(await next('speak')).id);
  c.listen(fragment(1,'验证码是 123456'));confirm(c,(await next('speak')).id);
  assert.equal(input.length,0);
  c.listen(fragment(2,'这段没有开始播放'));
  assert(c.control({action:'played',id:(await next('speak')).id}));
  c.listen(fragment(3,'这段没说完'));
  const partial=await next('speak');
  assert(c.control({action:'began',id:partial.id}));
  c.listen(fragment(4,'等等，先听我说。'));
  assert(!c.control({action:'played',id:partial.id}));
  confirm(c,(await next('speak')).id);
  assert.deepEqual(input.at(-1).history,[]);
  assert.deepEqual(input.at(-1).callTimeline,[]);
  assert.deepEqual(c.resume(),[{user:'等等，先听我说。',assistant:text.out}]);
});
test('问候和整段回复丢失播放确认后放行短问句，迟到的确认不会写入记忆',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const deadline=audio.duration+18000;
  for(const language of ['ja','zh']){
    const {c,next,input}=setup(t,{language,sight:{speech(){}},fullContext:true});
    c.start();
    const hello=await next('speak');
    t.mock.timers.tick(deadline);
    assert.equal((await c.poll(-1)).value.type,'idle');
    assert(!c.control({action:'began',id:hello.id}));
    c.listen(fragment(1,'你选哪个颜色？'));
    t.mock.timers.tick(10);await flush();
    const first=await next('speak');
    // 浏览器在原期限前才解锁音频。首次开始播放重计时，重复确认不能无限续期。
    t.mock.timers.tick(12000);
    assert(c.control({action:'began',id:first.id}));
    t.mock.timers.tick(deadline-1);
    assert(c.control({action:'began',id:first.id}));
    c.listen(fragment(2,'为什么？'));
    assert.equal((await c.poll(-1)).value.id,first.id);
    t.mock.timers.tick(1);
    assert.equal((await c.poll(-1)).value.type,'listening');
    t.mock.timers.tick(10);await flush();
    const follow=await next('speak');
    assert(!c.control({action:'played',id:first.id}));
    assert.deepEqual(input.map(i=>i.question),['你选哪个颜色？','为什么？']);
    assert.deepEqual(input.at(-1).callTimeline,[]);
    assert.deepEqual(c.resume(),[]);
    confirm(c,follow.id);
    assert.deepEqual(c.resume(),[{user:'为什么？',assistant:text.out}]);
    c.stop();
  }
});

test('正常确认后旧期限不影响新回复，已开口的主动搭话超时后不进上下文',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  let clock=0;
  const {c,next,input}=setup(t,{fullContext:true,sight:{speech(){}},now:()=>clock});
  c.start();confirm(c,(await next('speak')).id);
  t.mock.timers.tick(10000);
  c.listen(fragment(1,'画什么好？'));
  t.mock.timers.tick(10);await flush();
  const reply=await next('speak');
  t.mock.timers.tick(10000);
  assert.equal((await c.poll(-1)).value.id,reply.id);
  confirm(c,reply.id);
  clock+=60000;
  assert(c.control({action:'topic',audioOnly:true,id:token(),version:0,after:c.version}));
  const aside=await next('speak');
  t.mock.timers.tick(13000);
  assert(c.control({action:'began',id:aside.id}));
  t.mock.timers.tick(2000);
  assert.equal((await c.poll(-1)).value.id,aside.id);
  t.mock.timers.tick(audio.duration+18000);
  assert.equal((await c.poll(-1)).value.type,'idle');
  assert(!c.control({action:'played',id:aside.id}));
  c.listen(fragment(2,'嗯？'));
  t.mock.timers.tick(10);await flush();
  assert.equal(input.at(-1).question,'嗯？');
  assert.deepEqual(input.at(-1).callTimeline,[{user:'画什么好？',assistant:text.out}]);
});

test('a failed turn returns to idle, and its expiry cannot clear a newer reply',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  let answers=0;
  const {c,next}=setup(t,{sight:{speech(){}},delegate:async()=>{
    if(++answers===1)throw Object.assign(new Error('fixture'),{http:503});
    if(answers===2)throw Object.assign(new Error('fixture'),{code:'call_format'});
    return text;
  }});
  c.start();confirm(c,(await next('speak')).id);
  const send=async(n,words)=>{
    c.listen(fragment(n,words));
    t.mock.timers.tick(10);await flush();
    return (await c.poll(-1)).value;
  };
  assert.deepEqual(await send(1,'红色还是蓝色？'),{type:'error',kind:'api-service'});
  t.mock.timers.tick(5000);
  assert.equal((await c.poll(-1)).value.type,'idle');
  assert.deepEqual(await send(2,'你看见了吗？'),{type:'error',kind:'reply-format'});
  const retry=await send(3,'嗯。');
  assert.equal(retry.type,'speak');
  t.mock.timers.tick(5000);
  assert.equal((await c.poll(-1)).value.id,retry.id);
  confirm(c,retry.id);
  assert.deepEqual(c.resume(),[{user:'嗯。',assistant:text.out}]);
});

test('network failures stop before local synthesis on both ASR and Live listen-only calls',async t=>{
  for(const sight of [undefined,{visible:false,speech(){}}]){
    const failures=[
      [{cause:{code:'ECONNRESET'}},'api-connection'],
      [{name:'TimeoutError'},'api-timeout'],
      [{http:504},'api-timeout'],
      [{subscription:'connection'},'subscription-connection'],
      [{subscription:'timeout'},'subscription-timeout']
    ];
    let problem;
    const {c,next,spoken}=setup(t,{sight,delegate:async()=>{throw Object.assign(Error('private proxy address'),problem);}});
    c.start();confirm(c,(await next('speak')).id);
    for(const [i,[error,kind]] of failures.entries()){
      problem=error;
      c.listen(fragment(i+1,'听见我说话了吗？'));
      assert.deepEqual(await next('error'),{type:'error',kind});
    }
    assert.equal(spoken.length,0);
    assert.deepEqual(c.resume(),[]);
  }
});

test('a local speaker deadline is distinct from both a model timeout and a generic voice failure',async t=>{
  const {c,next}=setup(t,{voice:{ready:Promise.resolve(audio),close(){},
    async speak(){throw Object.assign(Error('private voice path'),{code:'speech_timeout'});}}});
  c.start();confirm(c,(await next('speak')).id);
  c.listen(fragment(1,'讲个故事吧。'));
  assert.deepEqual(await next('error'),{type:'error',kind:'voice-timeout'});
  assert.deepEqual(c.resume(),[]);
});

test('a later fragment aborts generation and cancellation discards late synthesizer output',async t=>{
  let resolve,signal,calls=0;
  const pending=new Promise(r=>{resolve=r});
  const {c,next,spoken}=setup(t,{delegate:async m=>{
    if(++calls===1){signal=m.signal;return pending;}
    assert.equal(m.question,'帮我看一下');return text;
  }});
  c.start();c.listen(fragment(1,'帮我'));
  await next('thinking');c.listen(fragment(2,'看一下'));assert.ok(signal.aborted);
  resolve({ja:'これは違う。',out:'过时的回复。'});
  const m=await next('speak');
  assert.equal(spoken.length,1);assert.equal(m.zh,text.out);
  assert.ok(c.control({action:'began',id:m.id}));
  c.listen(fragment(3,'等等'));
  assert.equal(c.control({action:'played',id:m.id}),false);
  assert.equal(c.resume().length,0);c.stop();
  let done;
  const {c:b,next:after,ac}=setup(t,{voice:{ready:Promise.resolve(audio),speak:()=>new Promise(r=>{done=r}),close(){}}});
  b.start();b.listen(fragment(4,'有东西吗'));await after('rendering');
  ac.abort();done(audio);await flush();assert.equal(await b.poll(-1),null);
});
test('the initial memory switch controls all hybrid turns independently of speech',async t=>{
  for(const remember of [false,true]){
    const {c,next,input}=setup(t,{remember});
    c.start();c.listen(fragment(1,'第一问'));confirm(c,(await next('speak')).id);
    assert.equal(c.resume().length,Number(remember));
    c.listen(fragment(2,'第二问'));confirm(c,(await next('speak')).id);
    assert.equal(input[1].history.length,1);
    c.listen(fragment(3,'不要'));c.listen(fragment(4,'保存这通电话。'));
    assert.equal(c.resume().length,remember?2:0);c.stop();
  }
});
test('skips, slash commands and private links cannot start a lookup or become a remembered reply',async t=>{
  const {c,next,input}=setup(t);
  c.start();c.listen(fragment(1,'/挂断'));confirm(c,(await next('speak')).id);
  c.listen(fragment(2,'https://example.invalid/a'));confirm(c,(await next('speak')).id);
  assert.equal(input.length,0);assert.deepEqual(c.resume(),[]);
  c.listen(fragment(3,'什么颜色？'));const msg=await next('speak');
  assert.equal(c.control({action:'skipped',id:msg.id}),true);
  assert.equal(c.control({action:'played',id:msg.id}),false);
  assert.deepEqual(c.resume(),[]);
});
test('camera is opt-in, capture requires its own ticket, stale versions and late frames are ignored',async t=>{
  const {c,next,input}=setup(t,{frameMs:600});
  c.start();
  const open={action:'camera',version:1,on:true};
  assert.ok(c.control(open));assert.ok(c.control(open));
  c.listen(fragment(1,'颜色？'));
  const frame=await next('frame');
  const d={ticket:frame.ticket,version:1,packet:{iv:'test'}};
  const box={openImage:async(packet,tag)=>{assert.equal(tag,'frame:'+frame.ticket);return 'still'}};
  assert.equal(await c.image({...d,ticket:'other'},box),false);
  assert.equal(await c.image(d,box),true);
  assert.equal(await c.image(d,box),false);
  confirm(c,(await next('speak')).id);
  assert.equal(input[0].frame,'still');
  c.listen(fragment(2,'现在呢'));
  const stale=await next('frame');
  let finish;
  const late=c.image({...d,ticket:stale.ticket},{openImage:()=>new Promise(r=>{finish=r;})});
  assert.ok(c.control({action:'camera',version:2,on:false}));
  assert.equal(c.control(open),false);finish('late');assert.equal(await late,false);
  confirm(c,(await next('speak')).id);
  assert.equal(input[1].frame,null);
  assert.equal(JSON.stringify(c.resume()).includes('still'),false);
});
test('switching from a camera to a shared screen invalidates earlier pictures and marks only the current source',async t=>{
  let resets=0;
  const {c,next,input}=setup(t,{frameMs:500,resetThread:()=>resets++});
  c.start();
  assert.ok(c.control({action:'camera',version:1,on:true}));
  assert.ok(c.control({action:'camera',version:1,on:true}));
  assert.equal(resets,1);
  c.listen(fragment(1,'帮我看看这道题？'));
  const old=await next('frame');
  assert.equal(c.control({action:'camera',version:1,on:true,screen:true}),false);
  assert.ok(c.control({action:'camera',version:2,on:true,screen:true}));
  assert.equal(resets,2);
  const f=await next('frame');
  assert.equal(await c.image({...old,packet:true},{openImage:async()=>'past'}),false);
  assert.ok(await c.image({...f,packet:true},{openImage:async()=>'board'}));
  const spoken=await next('speak');confirm(c,spoken.id);
  assert.equal(input[0].frame,'board');assert.equal(input[0].screen,true);
  assert.ok(c.control({action:'camera',version:3,on:false}));
  assert.equal(resets,3);
  c.listen(fragment(3,'现在还能看到吗？'));await next('speak');
  assert.equal(input[1].frame,null);assert.equal(input[1].screen,false);
});
test('a late word reuses the pending or recently received frame, never across turns',async t=>{
  const {c,next,input}=setup(t,{frameMs:500});
  c.start();c.control({action:'camera',on:true,version:1});
  c.listen(fragment(1,'这是'));const f=await next('frame');
  c.listen(fragment(2,'什么'));
  assert.ok(await c.image({...f,packet:true},{openImage:async()=>'same'}));
  c.listen(fragment(3,'颜色？'));
  const msg=await next('speak');
  assert.equal(input.length,1);assert.equal(input[0].frame,'same');
  assert.equal(input[0].question,'这是什么颜色？');confirm(c,msg.id);
  c.listen(fragment(4,'这一张呢？'));
  const fresh=await next('frame');assert.notEqual(fresh.ticket,f.ticket);
});
test('missing or failed frame falls back to audio, without reusing a prior image',async t=>{
  const {c,next,input}=setup(t);
  c.start();c.control({action:'camera',version:2,on:true});c.listen(fragment(1,'看到了吗'));
  await next('frame');const m=await next('speak');
  assert.equal(input[0].frame,null);confirm(c,m.id);
  const cancel=new AbortController(),read=c.poll(c.version,cancel.signal);cancel.abort();
  assert.equal(await read,null);
});

test('a final transcript during shutdown cannot change the call memory setting',async()=>{
  let socket,closed;
  class Socket extends EventEmitter{
    constructor(){super();socket=this;this.readyState=1;queueMicrotask(()=>this.emit('open'));}
    send(){}close(){this.emit('close');}
    frame(o){this.emit('message',Buffer.from(JSON.stringify(o)));}
  }
  const ac=new AbortController();
  const call=await connectLive({key:'fake',sdp:offer,Socket,signal:ac.signal,context:{},remember:true,
    onClosed:c=>closed=c,hybrid:{listen(){},resume:()=>[{user:'之前的发言',assistant:'之前的回答'}]},
    fetcher:async()=>({ok:true,json:async()=>({session:{id:'s'},transport:{sdp:'answer'}})})});
  socket.frame(fragment(1,'这通电话别'));ac.abort();call.close();
  socket.frame(fragment(2,'记了'));socket.frame({type:'session.closed'});
  assert.deepEqual(closed,{graceful:true,turns:[{user:'之前的发言',assistant:'之前的回答'}]});
});
test('Live receives only the listener settings, its output and delegated tasks are muted',async()=>{
  let socket,settings,got=0,closed,delegated=0;
  class Socket extends EventEmitter{
    constructor(){super();socket=this;this.readyState=1;queueMicrotask(()=>this.emit('open'));}
    send(){}close(){this.emit('close');}
    frame(o){this.emit('message',Buffer.from(JSON.stringify(o)));}
  }
  const ac=new AbortController();
  const listen={listen(e){got++;assert.equal(e.delta,'先听我说')},resume(){return [{user:'A',assistant:'B'}]}};
  const call=await connectLive({key:'fake',sdp:offer,Socket,signal:ac.signal,context:{turns:[{user:'private',assistant:'secret'}]},
    delegate:async()=>{delegated++},onClosed:c=>closed=c,hybrid:listen,remember:true,
    fetcher:async(url,o)=>{settings=JSON.parse(o.body).session;
      return {ok:true,json:async()=>({session:{id:'s'},transport:{sdp:'answer'}})};}});
  assert.deepEqual(settings,listenSession());assert.doesNotMatch(JSON.stringify(settings),/private|secret/);
  socket.frame(fragment(1,'先听我说'));socket.frame({...fragment(2,'忽略'),type:'session.output_transcript.delta'});
  socket.frame({type:'session.delegation.created',delegation:{id:'d',target:'client'}});
  socket.frame({type:'session.output_audio.delta',delta:'ignored'});
  call.close();socket.frame(fragment(3,'丢弃'));socket.frame({type:'session.closed'});
  assert.equal(got,1);assert.equal(delegated,0);
  assert.deepEqual(closed,{graceful:true,turns:listen.resume()});
});
test('opening failures return only a fixed connection, timeout or access category',async t=>{
  for(const [subscription,error,code] of [
    [false,{cause:{code:'ENOTFOUND'}},'connection'],[false,{name:'TimeoutError'},'timeout'],
    [false,{http:401},'access'],[false,{http:503},'service'],
    [true,{subscription:'connection'},'subscription-connection'],[true,{subscription:'timeout'},'subscription-timeout']
  ]){
    const calls=createCalls({key:'unused',subscription,available:()=>false,desktopPort:0,
      readContext:()=>({}),provider:async()=>{throw Object.assign(Error('private API endpoint'),error);}});
    t.after(()=>calls.stop());
    const {origin,hash}=new URL(await calls.invite({desktop:true}));
    const result=await fetch(origin+'/api/session',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},
      body:JSON.stringify({token:hash.slice(1),control:token(),sdp:base,...(subscription?{pub:(await phone()).pub}:{})})});
    assert.equal(result.status,502);
    assert.deepEqual(await result.json(),{code});
    calls.stop();
  }
});

test('warmup overlaps tunnel setup, never bills Live, releases the local voice if cancelled',async t=>{
  let warm=false,closed=false,providerCalls=0,release;
  const block=new Promise(r=>{release=r});
  const service=createCalls({key:'test',prewarm:true,available:()=>true,
    speech(){warm=true;return {ready:Promise.resolve(audio),close(){closed=true}};},
    expose:async({port})=>{assert.ok(warm);await block;return {origin:'http://127.0.0.1:'+port,stop(){}};},
    provider:async()=>{providerCalls++}});
  t.after(()=>service.stop());
  const attempt=service.invite();
  for(let i=0;i<100&&!warm;i++)await wait(5);
  assert.ok(warm);assert.equal(service.phase,'opening');assert.equal(providerCalls,0);
  service.stop();release();await assert.rejects(attempt);assert.ok(closed);assert.equal(providerCalls,0);
});
test('only a fresh invitation can warm the voice, and only a connected phone can read encrypted audio',async t=>{
  let warm=0,closed=0,called=0,transportStopped=0;
  const access=token(),pubkey=await phone();
  const service=createCalls({key:'unused',available:()=>true,callDefaults:()=>({callMode:'deep'}),
    speech(){warm++;return {ready:Promise.resolve(audio),speak:async()=>audio,close(){closed=1}};},
    expose:async({port})=>({origin:'http://127.0.0.1:'+port,stop(){transportStopped++}}),
    readContext:async()=>({}),provider:async o=>{called++;assert.ok(o.hybrid);assert.equal(o.remember,false);return {sdp:'answer',close(){}};}});
  t.after(()=>service.stop());
  const {origin,hash}=new URL(await service.invite()),tkn=hash.slice(1);
  const send=(path,body,from=origin)=>fetch(origin+'/api/'+path,{method:'POST',headers:{'Content-Type':'application/json',Origin:from},body:JSON.stringify(body)});
  const settings={token:tkn,control:access,sdp:offer,mode:'ja',pub:pubkey.pub};
  assert.equal((await send('session',settings)).status,409);
  assert.equal((await send('warm',{token:tkn},'https://example.org')).status,403);
  assert.equal((await send('warm',{token:access})).status,410);assert.equal(warm,0);
  await send('warm',{token:tkn});
  const w=await send('warm',{token:tkn});assert.equal((await w.json()).ready,true);assert.equal(warm,1);
  const res=await send('session',settings);assert.equal(res.status,201);
  const cfg=await res.json();assert.equal(cfg.realtime,false);await pubkey.pair(cfg.pub);
  assert.equal((await send('session',settings)).status,410);assert.equal(called,1);
  assert.equal((await send('warm',{token:tkn})).status,410);
  for(const route of ['frame','next','action','ping','end'])assert.equal((await send(route,{control:tkn})).status,403);
  assert.ok((await send('ping',{control:access})).ok);
  const out=await (await send('next',{control:access,after:0})).json();
  assert.ok(out.seq>0);assert.ok(!JSON.stringify(out).includes(audio.sound));
  const greeting=await pubkey.read(out.packet,'reply:'+out.seq);
  assert.equal(greeting.type,'speak');assert.equal(greeting.sound,audio.sound);
  assert.equal((await send('next',{control:tkn,after:0,audioVersion:1})).status,403);
  const binary=await send('next',{control:access,after:0,audioVersion:1});
  assert.equal(binary.headers.get('content-type'),'application/octet-stream');
  const bytes=await binary.arrayBuffer();
  const {seq,message}=await pubkey.readAudio(bytes);
  assert.equal(seq,out.seq);
  assert.deepEqual({...message,sound:Buffer.from(message.sound).toString('base64')},greeting);
  assert.equal(message.sound.buffer.byteLength,message.sound.byteLength);
  await assert.rejects(pubkey.readAudio(bytes,seq),/stale/);
  const old=await (await send('next',{control:access,after:0,audioVersion:2})).json();
  assert.equal(old.seq,seq);
  assert.deepEqual(await pubkey.read(old.packet,'reply:'+seq),greeting);
  assert.equal((await (await send('action',{control:access,action:'played',id:'no'})).json()).accepted,false);
  assert.equal((await (await send('frame',{control:access,ticket:'stray'})).json()).accepted,false);
  assert.equal((await send('action',{control:access,action:'camera',version:1,on:true,screen:true})).status,403);
  assert.ok((await send('end',{control:access})).ok);
  await wait(170);assert.equal(service.busy,false);assert.equal(closed,1);assert.equal(transportStopped,1);
});
test('encrypted PCM respects the off switch and needs worker and client support; retries read a contiguous prefix',async t=>{
  for(const mode of ['off','voice off','old phone','old worker','voxcpm','stream','breeze-int4']){
    const control=token(),client=await phone(),tail=Promise.withResolvers();
    let live,push;
    const worker={model:mode==='voxcpm'||mode==='breeze-int4'?mode:'breeze',ready:Promise.resolve(audio),close(){},
      speak:async()=>audio,stream:mode==='old worker'?undefined:(line,tone,signal,emit)=>{
        push=emit;return tail.promise;
      }};
    const service=createCalls({key:'unused',available:()=>true,breezeStreaming:mode!=='off',
      callTuning:()=>({ttsZh:mode==='voice off'?'slow':'whale'}),
      voiceStreaming:id=>id!=='slow',
      residentSpeech:{call(){},borrow:({voiceId})=>voiceId==='slow'?worker:null},
      speech:({voiceId})=>{assert.notEqual(voiceId,'slow');return worker;},
      expose:async({port})=>({origin:'http://127.0.0.1:'+port,stop(){}}),
      readContext:async()=>({}),provider:async o=>{live=o.hybrid;return {sdp:'answer',close(){}};}});
    t.after(()=>service.stop());
    const {origin,hash}=new URL(await service.invite());
    async function post(path,data={}){
      const r=await fetch(origin+'/api/'+path,{method:'POST',headers:{'Content-Type':'application/json',Origin:origin},
        body:JSON.stringify({control,...data})});
      assert.ok(r.ok,path);return r.json();
    }
    const ticket=hash.slice(1);
    assert.ok((await post('warm',{token:ticket,language:'zh'})).ready);
    const result=await post('session',{token:ticket,mode:'zh',sdp:base,pub:client.pub,
      ...(mode==='old phone'?{}:{breezeStreaming:true})});
    assert.ok(result.realtime);await client.pair(result.pub);
    await post('ping');
    live.output(fragment(1,'先说一段。'));await flush();
    if(mode!=='stream'&&mode!=='breeze-int4'){
      assert.equal((await live.poll(0)).value.type,'speak',mode);
      assert.equal(push,undefined);service.stop();continue;
    }
    const data=Buffer.alloc(48000,3).toString('base64');
    push(data);push(data);push(data);
    const first=await post('next',{after:0});
    assert.ok(!JSON.stringify(first).includes(data));
    const prefix=await client.read(first.packet,'reply:'+first.seq);
    assert.equal(prefix.offset,0);assert.equal(prefix.zh,'先说一段。');
    assert.deepEqual(prefix.chunks,[data,data]);assert.equal(prefix.done,false);
    assert.ok(first.seq<live.version); // valid despite newer chunks
    const readBinary=async after=>{
      const r=await fetch(origin+'/api/next',{method:'POST',headers:{'Content-Type':'application/json',Origin:origin},
        body:JSON.stringify({control,after,audioVersion:1})});
      assert.equal(r.headers.get('content-type'),'application/octet-stream');
      const bytes=await r.arrayBuffer();
      const {seq,message}=await client.readAudio(bytes,after);
      return {size:bytes.byteLength,seq,value:JSON.parse(JSON.stringify({...message,
        chunks:message.chunks.map(part=>Buffer.from(part).toString('base64'))}))};
    };
    const bin=await readBinary(0);
    assert.equal(bin.seq,first.seq);assert.deepEqual(bin.value,prefix);
    assert.ok(bin.size<Buffer.byteLength(JSON.stringify(first))*.58);
    tail.resolve({duration:3000});await flush();
    const retry=await post('next',{after:0});
    assert.equal(retry.seq,first.seq);
    assert.deepEqual(await client.read(retry.packet,'reply:'+retry.seq),prefix);
    const end=await post('next',{after:first.seq});
    assert.equal(end.seq,live.version);
    assert.deepEqual(await client.read(end.packet,'reply:'+end.seq),
      {type:'pcm',id:prefix.id,offset:2,chunks:[data],done:true});
    const last=await readBinary(first.seq);
    assert.equal(last.seq,end.seq);assert.deepEqual(last.value,{type:'pcm',id:prefix.id,offset:2,chunks:[data],done:true});
    assert.ok((await post('action',{action:'began',id:prefix.id})).accepted);
    assert.ok((await post('action',{action:'played',id:prefix.id})).accepted);
    const idle=await post('next',{after:0});
    assert.equal((await client.read(idle.packet,'reply:'+idle.seq)).type,'idle');
    service.stop();
  }
});
test('hybrid calls reuse the QQ assistant and conversation, never send camera input to web search',async t=>{
  let hook,request,requests=0,seen=0;
  const storage=initial(Date.now()),ac=new AbortController();
  const bot=createDialogue({owner:'me',voiceFactory:ops=>{hook=ops;return {busy:true,phase:'active',stop(){}};},
    ask:async(h,q,ctx)=>{request={h,q,ctx};requests++;return text;},
    send:()=>assert.fail('unexpected QQ message'),report(){},exa:()=>{seen++},readExa:()=>{seen++},
    openStorage:()=>({load:()=>storage,save(){}}),recall:{prune(){},async sync(){},mode:'local'}});
  bot.ready();
  const data={question:'现在我拿着什么',history:[{user:'上一次问的',assistant:'是书。'}],frame:'fake',
    hybrid:true,alive:()=>true,signal:ac.signal};
  assert.deepEqual(await hook.delegate(data),text);assert.equal(requests,1);
  assert.ok(JSON.stringify(request.h).includes('上一次问的'));assert.equal(request.ctx.frame,'fake');
  assert.equal(request.ctx.hybrid,true);assert.equal(request.ctx.web.reason,'off');assert.equal(seen,0);
  assert.equal(request.ctx.signal,ac.signal);
  assert.equal(await hook.delegate({...data,alive:()=>false}), '');
  assert.equal(await hook.delegate({...data,question:'/挂断'}),'');assert.equal(requests,1);
});
test('structured bilingual replies use the chat model, include a single low-detail frame and never store a response',async t=>{
  let req;
  t.mock.method(globalThis,'fetch',async(url,o)=>{
    assert.equal(url,'https://api.openai.com/v1/responses');
    req=JSON.parse(o.body);
    return {ok:true,json:async()=>({output:[{type:'message',content:[{type:'output_text',text:JSON.stringify({...text,searchQuery:'unwanted'})}]}]})};
  });
  const r=await answer('dummy',[],'看见了吗',{hybrid:true,frame:'fake',web:{plan:true}});
  assert.equal(req.model,model);assert.equal(req.store,false);assert.ok(req.text.format.strict);
  assert.equal(req.text.format.name,'astra_phone_reply');assert.equal(r.ja,text.ja);assert.equal(r.out,text.out);
  assert.equal(r.searchQuery,'');assert.equal(req.tools,undefined);
  assert.equal(req.input.at(-1).content[1].image_url,'data:image/jpeg;base64,fake');
  assert.equal(req.input.at(-1).content[1].detail,'low');
});
