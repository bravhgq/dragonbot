import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {randomBytes} from 'node:crypto';
import {setTimeout as wait} from 'node:timers/promises';
import {createCalls} from '../../src/calls/live.mjs';
import {asrAvailable,asrFiles,asrManifest,localSession,maxPcm,qwenAsr,qwenAsrFiles,senseAsr,startAsr} from '../../src/calls/local-asr.mjs';
import {speechSamples} from '../../src/calls/local-asr-gate.mjs';
import {speechGate} from '../../src/calls/live-interruption.mjs';
import {callTranscript} from '../../src/calls/local-asr-runtime.mjs';
import {parseCompanion,installCompanion} from '../../src/companion.mjs';
import {createDialogue} from '../../src/chat/dialogue.mjs';
import {answer} from '../../src/chat/model.mjs';
import {forCall} from '../../src/chat/provider.mjs';
import {CodexSession} from '../../src/subscription/codex.mjs';
import {createRecall} from '../../src/memory/recall.mjs';
import {initial} from '../../src/memory/memory.mjs';

const micScript=readFileSync(new URL('../../web/call/local-mic.js',import.meta.url),'utf8');
const token=()=>randomBytes(24).toString('hex');
const from64=s=>Buffer.from(s,'base64');
const curve={name:'ECDH',namedCurve:'P-256'};
const aes={name:'AES-GCM',length:256};

test('local ASR is explicit, separate from API chat and never inferred from an older subscription',()=>{
  assert.equal(parseCompanion({callSource:'subscription'}).localAsr,false);
  const p=parseCompanion({callSource:'subscription',localAsr:true,subscriptionChatModel:'chat',subscriptionCallModel:'helper'});
  assert.equal(p.chatSource,'api');
  assert.equal(p.localAsr,true);
  assert.throws(()=>parseCompanion({callSource:'api',localAsr:true}));
  assert.throws(()=>parseCompanion({callSource:'subscription',localAsr:'false'}));
  assert.throws(()=>createCalls({localAsr:true}));
  assert(!asrAvailable('no-test-asr-model'));
  assert.throws(()=>startAsr({dir:'no-test-asr-model'}),/unavailable/);
});

test('SenseVoice call vocabulary fixes direct greetings without rewriting ordinary mentions or Qwen',()=>{
  for(const [heard,expected] of [
    ['嗯，大飞鱼。','嗯，大肥鱼。'],
    ['大飞宇，今天吃什么？','大肥鱼，今天吃什么？'],
    ['龙粮，陪我打会儿游戏。','龙娘，陪我打会儿游戏。'],
    ['大飞鱼帮我看一下。','大肥鱼帮我看一下。'],
    ['你好，大贼鱼。','你好，大肥鱼。'],
    ['嘿，龙粮，你在吗？','嘿，龙娘，你在吗？'],
    ['龙鸟。','龙娘。'],
    ['龙良早安！大非鱼醒醒。','龙娘早安！大肥鱼醒醒。']
  ]){
    const raw=' <|zh|><|NEUTRAL|><|Speech|>'+heard+' ';
    assert.equal(callTranscript(senseAsr,raw),expected);
    assert.equal(callTranscript(qwenAsr,raw),heard);
    assert.equal(callTranscript(senseAsr,expected),expected);
  }
  for(const line of ['我刚刚看到一条大飞鱼。','大飞鱼能飞多远？','我说的是大肥鱼，它听成了大飞鱼。',
    '中华龙鸟。','龙年快乐！','今年是龙年。','你好，大肥龙。','大肥鱼和龙娘。','']){
    assert.equal(callTranscript(senseAsr,line),line);
  }
});

test('local decoders share the detector but require only their own verified model files',()=>{
  assert.equal(asrManifest(senseAsr),asrFiles);
  assert.equal(asrManifest(qwenAsr),qwenAsrFiles);
  assert.equal(qwenAsrFiles['silero_vad.onnx'],asrFiles['silero_vad.onnx']);
  assert.equal(Object.keys(qwenAsrFiles).length,7);
  for(const [file,meta] of Object.entries(qwenAsrFiles)){
    assert(file==='silero_vad.onnx'||file.startsWith(qwenAsr+'/'));
    assert.match(meta.hash,/^[a-f0-9]{64}$/);
    assert(meta.size>0);
  }
  assert.equal(asrAvailable(undefined,'not-installed'),false);
  assert.throws(()=>startAsr({model:'../wrong'}),/unavailable/);
});

test('weak ASR detections need sustained voicing, while confident speech can be unvoiced',()=>{
  function detector(...regions){
    let queue=[];
    return {reset(){queue=[];},acceptWaveform(){},flush(){queue=[...regions];},
      isEmpty(){return !queue.length;},front(){return queue[0];},pop(){queue.shift();},clear(){queue=[];}};
  }
  const signal=new Float32Array(16000);
  const weak=detector({start:4000,samples:signal.subarray(4000,8000)});
  const none=detector();
  // A tap with a very short ringing tail can look speech-like to the first detector.
  for(let i=0;i<900;i++)signal[4400+i]=0.8*Math.exp(-i/400)*Math.sin(i/15);
  assert.equal(speechSamples(signal,weak,none),null);
  // A quiet 125 Hz syllable. A short reply should survive with both margins.
  for(let i=4000;i<8000;i++)signal[i]=0.012*Math.sin(i*2*Math.PI/128);
  const word=speechSamples(signal,weak,none);
  assert.equal(word.byteOffset/4,2080);
  assert.equal(word.length,7840);
  assert.equal(speechSamples(signal,none,weak),null);
  // A different alignment can recover a short vowel even when normal VAD
  // missed it. Only one intact buffer is returned for recognition.
  let passes=0;
  const shifted={...weak,reset(){passes++;},isEmpty(){return passes===1||weak.isEmpty();}};
  assert.equal(speechSamples(signal,shifted,none),signal);
  assert.equal(passes,2);
  const early=detector({start:0,samples:signal.subarray(0,1920)});
  assert.equal(speechSamples(signal,early,none),signal,'never crop away the actual voiced part');
  signal.fill(0);
  for(let i=0;i<signal.length;i++)signal[i]=i%2?0.01:-0.01;
  const whole=detector({start:400,samples:signal.subarray(400,15100)});
  assert.equal(speechSamples(signal,whole,none),null);
  assert.equal(speechSamples(signal,whole,weak),signal);
  const split=detector({start:800,samples:signal.subarray(800,4400)},{start:10000,samples:signal.subarray(10000,14200)});
  assert.equal(speechSamples(signal,split,whole),signal,'keep both clauses, their pause and their ends');
});

test('the audio worklet ignores silence and clicks, discards a muted partial word and splits long speech',()=>{
  for(const rate of [8000,12000,16000,44100,48000]){
    const packets=[];
    let Processor;
    runInNewContext(micScript,{sampleRate:rate,
      AudioWorkletProcessor:class{port={postMessage:data=>packets.push(data)};},
      registerProcessor(name,ctor){assert.equal(name,'dragonbot-listen');Processor=ctor;}
    });
    const p=new Processor();
    const feed=(frames,vol=0)=>{
      const n=rate*frames/50;
      const pcm=Float32Array.from({length:n},(_,i)=>vol*Math.sin(2*Math.PI*i*300/rate));
      for(let i=0;i<n;i+=128)p.process([[pcm.subarray(i,i+128)]]);
    };
    const enable=(on,epoch)=>p.port.onmessage({data:{on,epoch}});
    feed(30,.8);enable(true,1);feed(70,.001);feed(2,.5);feed(30);
    assert.equal(packets.length,0);
    feed(20,.8);enable(false,2);feed(26);enable(true,3);feed(31);
    assert.equal(packets.length,0);
    feed(18,.1);feed(29);assert.equal(packets.length,0);feed(1);
    assert.equal(packets.length,1);assert.equal(packets[0].epoch,3);assert.equal(packets[0].more,false);
    assert.equal(packets[0].pcm.byteLength,33*320*2);
    feed(730,.2);feed(30);
    assert.equal(packets.length,3);
    assert.equal(packets[1].more,true);
    assert.equal(packets[2].continuing,true);assert.equal(packets[2].more,false);
    assert(packets.every(x=>x.pcm.byteLength<=maxPcm));
  }
});

// Test the page's enable/disable path as well as the processor running in
// its own realm. The fallback is used by some embedded mobile browsers.
async function browserMic(worklet,asrPauseMs,boundary,options,send,onError=reason=>assert.fail(reason)){
  const window={},packets=[];
  const channel={connect(){},disconnect(){}};
  let push;
  const ctx={sampleRate:16000,createGain:()=>({...channel,gain:{}}),createMediaStreamSource:()=>channel,
    createScriptProcessor(){
      const node={...channel};
      push=pcm=>node.onaudioprocess({inputBuffer:{getChannelData:()=>pcm}});
      return node;
    }};
  if(worklet){
    let Processor;
    ctx.audioWorklet={async addModule(){
      runInNewContext(micScript,{sampleRate:ctx.sampleRate,currentTime:1,AudioWorkletProcessor:class{port={};},
        registerProcessor(name,ctor){Processor=ctor;}});
    }};
    window.AudioWorkletNode=class{
      constructor(){
        const p=new Processor();
        this.port={postMessage:data=>p.port.onmessage({data}),close(){}};
        p.port.postMessage=data=>this.port.onmessage({data});
        push=pcm=>p.process([[pcm]]);
      }
      connect(){} disconnect(){}
    };
  }
  runInNewContext(micScript,{window,AudioWorkletNode:window.AudioWorkletNode,AbortController,performance});
  const mic=await window.AstraLocalMic(ctx,{},(pcm,entry)=>{
    packets.push({...entry,bytes:pcm.byteLength});
    return send?.(pcm,entry);
  },onError,asrPauseMs,boundary,options);
  mic.enable(true);
  const feed=(frames,volume=0)=>push(typeof volume==='function'?Float32Array.from({length:frames*320},(_,i)=>volume(i)):
    new Float32Array(frames*320).fill(volume));
  return {mic,packets,feed};
}

for(const worklet of [true,false]){
  test((worklet?'Worklet':'兼容模式')+' 队列满时保留缺包序号并丢弃同句续包，下一句和解除静音后正常发送',async()=>{
    for(const [short,mute] of [[2,false],[3,false],[2,true]]){
      const ends=[],errors=[];
      const {mic,feed,packets}=await browserMic(worklet,600,seq=>ends.push(seq),{},null,reason=>errors.push(reason));
      // 在首包发送前填满三个位置，让第 4 包恰好落在长句中段或开头。
      for(let i=0;i<short;i++){feed(10,.1);feed(30);}
      feed((4-short)*700,.1);
      await wait(0);
      assert.equal(packets.length,3);
      assert(!mic.busy);
      if(mute){
        feed(10,.1);mic.enable(false);mic.enable(true);
      }else{
        feed(710,.1);feed(30);await wait(0);
        assert.equal(packets.length,3);
      }
      feed(710,.1);feed(30);await wait(0);
      const next=mute?5:7;
      assert.deepEqual(errors,['slow']);
      assert.deepEqual(ends,[...Array.from({length:short},(_,i)=>i+1),next+1]);
      assert.deepEqual(packets.map(p=>[p.seq,p.phrase,p.more]),[
        [1,1,false],[2,2,false],[3,3,short===2],[next,next,true],[next+1,next,false]
      ]);
      assert(!mic.busy);
      mic.close();
    }
  });
  test((worklet?'Worklet':'兼容模式')+' 仅在持续发声时提示降音，短句自动断句且尊重显式停顿',async()=>{
    const vowel=i=>.03*Math.sin(2*Math.PI*i/80);
    for(const [autoPause,ms,frames] of [[true,600,18],[false,600,30],[false,420,21],[false,1000,50]]){
      const hints=[],ends=[];
      const {mic,packets,feed}=await browserMic(worklet,ms,(_,ms)=>ends.push(ms),{autoPause,activity:v=>hints.push(v)});
      feed(2,vowel);feed(15);feed(8,i=>i%2?.3:-.3);feed(8,.05);
      assert.deepEqual(hints,[]);
      mic.enable(false);mic.enable(true);
      feed(4,vowel);assert.deepEqual(hints,[]);
      feed(1,vowel);assert.deepEqual(hints,[true]);assert(mic.talking);
      assert.equal(packets.length,0);
      feed(10,vowel);feed(frames-1);assert.deepEqual(ends,[]);
      feed(1);await wait(0);
      assert.deepEqual(ends,[frames*20]);assert.deepEqual(hints,[true,false]);
      assert.equal(packets.length,1);
      feed(8,vowel);mic.enable(false);assert.deepEqual(hints,[true,false,true,false]);
      mic.enable(true);feed(35);await wait(0);assert.equal(packets.length,1);
      mic.close();
    }
  });
  test((worklet?'Worklet':'兼容模式')+' 长句和中途犹豫保留完整静音等待',async()=>{
    const vowel=i=>.04*Math.sin(2*Math.PI*i/80),ends=[];
    const {mic,feed}=await browserMic(worklet,600,(_,ms)=>ends.push(ms),{autoPause:true});
    feed(48,vowel);feed(29);assert.deepEqual(ends,[]);feed(1);
    feed(12,vowel);feed(12);feed(10,vowel);feed(29);assert.deepEqual(ends,[600]);feed(1);
    assert.deepEqual(ends,[600,600]);mic.close();
  });
  test((worklet?'worklet':'fallback')+' honors the selected silence interval and restores it after unmuting',async()=>{
    for(const [ms,frames] of [[undefined,30],[0,30],[6000,30],[100,5],[420,21],[601,31],[800,40],[5000,250]]){
      const {mic,packets,feed}=await browserMic(worklet,ms);
      for(let i=0;i<2;i++){
        if(i){mic.enable(false);mic.enable(true);}
        feed(16,.1);feed(frames-1);
        assert(!mic.busy);
        feed(10,.1);feed(frames-1);
        assert(!mic.busy);
        feed(1);
        assert(mic.busy);
        await wait(0);
        assert.equal(packets.length,i+1);
        assert.equal(packets[i].phrase,i+1);
        assert.equal(packets[i].bytes,(26+frames-1+Math.min(frames,6))*640);
      }
      mic.close();
    }
  });
}

test('本机识别保留完整留白，抢话只计算有效发声，跨包时合并同一句',async()=>{
  const tone=i=>.03*Math.sin(2*Math.PI*i/80);
  for(const [lead,frames,pause,text,immediate] of [
    [0,20,0,'明天出门',false],[9,20,0,'明天出门',false],[9,20,10,'明天出门',false],
    [9,34,0,'明天出门',false],[9,35,0,'明天出门',true],[9,8,0,'停！',true],[0,700,0,'明天出门',true]
  ]){
    const heard=[],lengths=[];
    let clock=0;
    const session=localSession({now:()=>clock,signal:new AbortController().signal,remember:false,onClosed(){},
      hybrid:{listen:e=>heard.push(e),stop(){}},
      recognizer:{async recognize(pcm){lengths.push(pcm.length);return lengths.length===1?text:'';},close(){}}});
    const {mic,feed,packets}=await browserMic(true,600,null,{autoPause:true},(pcm,entry)=>{
      // 模拟旧接听页。请求只提供既有序号、分组和音频，不需要另报时长。
      assert.deepEqual(Object.keys(entry).sort(),['more','phrase','seq']);
      return session.hear(entry,{openAudio:async()=>Buffer.from(pcm)});
    });
    clock=20000;
    feed(lead,.001);feed(frames/2,tone);
    feed(pause,.001);feed(frames/2,tone);feed(30,.001);
    await wait(0);
    assert.equal(heard.length,1);
    assert.equal(heard[0].voicedMs,frames*20);
    assert.deepEqual(lengths,packets.map(p=>p.bytes));
    assert.equal(lengths.reduce((a,b)=>a+b,0),(lead+frames+pause+6)*640);
    const gate=speechGate('zh');
    assert.equal(!!gate.push(heard[0],{busy:true}),immediate);
    assert.equal(gate.atBoundary()?.delta,immediate?undefined:text);
    mic.close();session.close();
  }
});

test('a pause straddling a 14-second packet boundary is counted once and closes the same phrase',async()=>{
  const ends=[];
  const {mic,packets,feed}=await browserMic(true,800,(seq,ms)=>ends.push([seq,ms]));
  feed(680,.12);feed(39);await wait(0);
  assert.equal(packets.length,1);
  assert(packets[0].more);
  feed(1);await wait(0);
  assert.deepEqual(packets.map(x=>[x.phrase,x.more]),[[1,true],[1,false]]);
  assert.deepEqual(ends,[[2,800]]);
  assert(packets.every(x=>x.bytes>=3200&&x.bytes<=maxPcm));
  mic.close();
});

async function fixture(t,overrides={}){
  const inputs=[],asked=[],commits=[],workers=[],words=[],control=token();
  let live=0,translations=0;
  const audio={duration:420,fmt:'wav',sound:'YQ=='};
  const instance=createCalls({subscription:true,localAsr:true,desktopPort:0,provider:()=>{live++;throw Error('no Live');},
    available:l=>l==='ja',canRecognize:()=>true,readContext:()=>({notes:[],turns:[]}),
    artwork:()=>null,avatar:()=>null,callTuning:()=>({callSound:'native',topicsEnabled:false}),
    recognizer:()=>{
      const engine={ready:Promise.resolve(),async recognize(buffer){inputs.push(buffer);return words.shift()??'';},
        close(){engine.closed=true;}};
      workers.push(engine);return engine;
    },
    speech:()=>({ready:Promise.resolve(audio),speak:async()=>audio,close(){}}),
    delegate:async opts=>{asked.push(opts);return {out:'好啊，去海边吧。',ja:'いいよ、海に行こう。',tone:'warm'};},
    translate:async()=>{translations++;},
    describe:async()=> '有一枚贝壳。',onCommit:turns=>commits.push(turns),...overrides});
  t.after(()=>{instance.stop();assert.equal(live,0);assert.equal(translations,0,'local ASR replies already include subtitles');});
  const {origin,hash}=new URL(await instance.invite({desktop:true,video:false}));
  const post=(path,values={})=>fetch(origin+'/api/'+path,{method:'POST',headers:{origin,'Content-Type':'application/json'},
    body:JSON.stringify({control,...values}),signal:AbortSignal.timeout(4800)});
  const json=async(...args)=>{
    const response=await post(...args);
    assert(response.ok,args[0]+' '+response.status);
    return response.json();
  };
  const pair=await crypto.subtle.generateKey(curve,false,['deriveKey']);
  const pub=Buffer.from(await crypto.subtle.exportKey('raw',pair.publicKey)).toString('base64');
  const auth={token:hash.slice(1)};
  const request={...auth,pub,mode:'ja',localAsr:true,remember:true};
  let after=0,key;
  const start=async (remember=true)=>{
    assert.equal((await json('warm',{...auth,revision:1,language:'ja'})).ready,true);
    const session=await json('session',{...request,remember});
    assert.equal(session.localAsr,true);assert.equal(session.realtime,false);assert.equal(session.sdp,undefined);
    const remote=await crypto.subtle.importKey('raw',from64(session.pub),curve,false,[]);
    key=await crypto.subtle.deriveKey({name:'ECDH',public:remote},pair.privateKey,aes,false,['encrypt','decrypt']);
    await json('ping');
    return session;
  };
  const seal=async(tag,bytes)=>{
    const iv=randomBytes(12);
    const box=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:Buffer.from(tag)},key,bytes);
    return {iv:iv.toString('base64'),box:Buffer.from(box).toString('base64')};
  };
  const next=async type=>{
    for(let i=0;i<10;i++){
      const r=await json('next',{after});if(!r.packet)continue;
      after=r.seq;
      const dec=await crypto.subtle.decrypt({name:'AES-GCM',iv:from64(r.packet.iv),additionalData:Buffer.from('reply:'+after)},key,from64(r.packet.box));
      const m=JSON.parse(Buffer.from(dec).toString());
      if(m.type===type)return m;
      assert.notEqual(m.type,'error',m.kind);
    }
    assert.fail('no '+type);
  };
  const ack=async(id,action)=>assert.equal((await json('action',{action,id})).accepted,true);
  const play=async()=>{const m=await next('speak');await ack(m.id,'began');await ack(m.id,'played');return m;};
  const packet=async(seq,phrase=seq,more=false,bytes=Buffer.alloc(12000,5))=>({
    seq,phrase,more,packet:await seal('mic:'+seq+':'+phrase+':'+Number(more),bytes)});
  const hear=async(...args)=>(await json('listen',await packet(...args))).accepted;
  const reaction=async after=>{
    const r=await json('reactions',{after});
    const dec=await crypto.subtle.decrypt({name:'AES-GCM',iv:from64(r.packet.iv),additionalData:Buffer.from('reaction:'+r.seq)},key,from64(r.packet.box));
    return JSON.parse(Buffer.from(dec).toString());
  };
  return {post,json,instance,auth,request,inputs,asked,commits,workers,words,start,seal,packet,hear,next,play,ack,reaction};
}

test('timing follows the temporary switch and returns only durations on the encrypted reply',async t=>{
  for(const enabled of [true,false]){
    const f=await fixture(t,{callTuning:()=>({callTiming:!enabled,topicsEnabled:false})});
    assert.equal(!!(await f.json('check',f.auth)).callTiming,!enabled);
    if(enabled)f.request.callTiming=true;
    await f.start(!enabled);
    assert.equal((await f.play()).timing,undefined);
    f.words.push('大肥鱼，','去海边吗？');
    await f.hear(1,1,true);await f.hear(2,1);
    const {timing}=await f.play();
    if(enabled){
      assert.deepEqual(Object.keys(timing).sort(),['asrMs','hostMs','seq','ttsMs']);
      assert.equal(timing.seq,2);
      assert.ok(timing.hostMs>=timing.asrMs+timing.ttsMs);
    }else assert.equal(timing,undefined);
    assert.doesNotMatch(JSON.stringify(f.asked),/asrMs|hostMs|ttsMs|timing/);
    f.instance.stop('ended',false);
    assert.doesNotMatch(JSON.stringify(f.commits),/asrMs|hostMs|ttsMs|timing/);
    assert.equal(f.commits.length,enabled?0:1);
  }
});

test('all local ASR providers use the separate encrypted auxiliary channel. No rules enter speech, phone or memory',async t=>{
  for(const mode of ['full','reduced','hidden','disabled','zero','custom','api','subscription']){
    const source=['custom','api','subscription'].includes(mode)?mode:'deepseek';
    const enabled=!['hidden','disabled','zero'].includes(mode);
    const settings={intensity:mode==='zero'?0:100,gestures:{move_7:{kind:'motion',index:0}},
      rules:{gestures:{move_7:{name:'抬手',when:'临别告别',side:'output'}}}};
    const asked=[],spoken=[],sound={duration:300,fmt:'wav',sound:'YQ=='};
    const judged=[];
    const f=await fixture(t,{subscription:source==='subscription',localService:source,
      judge:async(choices,text)=>{
        judged.push({choices,text});
        return {expression:'tender',gesture:mode==='reduced'||judged.length===1?'none':'move_7',intensity:'low'};
      },
      avatar:()=>({decisions:false,custom:true,kind:'cubism',settings,model:Buffer.from('test')}),
      speech:()=>({ready:Promise.resolve(sound),speak:async(...args)=>{spoken.push(args.slice(0,2));return sound;},close(){}}),
      delegate:async args=>{
        asked.push(args);
        return {out:'晚安，明天见。',ja:'おやすみ、また明日。',tone:'soft',
          reaction:{expression:'tender',gesture:mode==='reduced'?'none':'move_7',intensity:'low',extra:'ignored'}};
      }});
    const preview=await f.json('check',f.auth);
    assert.equal(preview.avatar.decisions,false);
    assert.equal(!!preview.avatar.replyCues,mode!=='zero');
    assert.doesNotMatch(JSON.stringify(preview),/抬手|临别告别/);
    if(mode!=='hidden')f.request.avatarMode=mode==='reduced'?'reduced':'full';
    Object.assign(f.request,{replyCues:mode!=='disabled',cueRules:{gestures:{move_9:{when:'注入的条件'}}},reactions:true});
    const session=await f.start(mode!=='reduced');
    assert.equal(!!session.replyCues,enabled);
    assert.doesNotMatch(JSON.stringify(session),/抬手|临别告别|注入的条件/);
    assert.equal((await f.post('reactions',{control:token(),after:0})).status,403);
    if(!enabled)assert.equal((await f.post('reactions',{after:0})).status,403);
    assert.equal((await f.play()).reaction,undefined);
    f.words.push('我要去','睡觉了，晚安。');
    assert(await f.hear(1,1,true));assert(await f.hear(2,1));
    const m=await f.play();
    assert.equal(asked.length,1);
    assert.equal(asked[0].question,'我要去睡觉了，晚安。');
    assert.equal(asked[0].replyCues,undefined);
    assert.doesNotMatch(JSON.stringify(asked),/注入的条件|临别告别/);
    assert.deepEqual(judged.map(x=>x.text),enabled?['我要去睡觉了，晚安。','おやすみ、また明日。']:[]);
    assert.doesNotMatch(JSON.stringify(judged),/注入的条件/);
    if(enabled){
      assert.doesNotMatch(judged[0].choices.prompt,/临别告别/);
      if(mode!=='reduced')assert.match(judged[1].choices.prompt,/临别告别/);
      const cue=await f.reaction(0);
      assert.equal(cue.side,'output');assert.equal(cue.id,m.id);
      assert.deepEqual(cue.reaction,{expression:'tender',gesture:mode==='reduced'?'none':'move_7',intensity:'low'});
    }
    assert.equal(m.zh,'晚安，明天见。');
    assert.deepEqual(spoken,[['おやすみ、また明日。','soft']]);
    assert.equal(m.reaction,undefined);
    f.instance.stop();
    assert.deepEqual(f.commits,mode==='reduced'?[]:[[{user:'我要去睡觉了，晚安。',assistant:'晚安，明天见。'}]]);
  }
});

test('warm-up reuses one recognizer and cancelling a never-answered link releases it',async t=>{
  const speakers=[];
  const f=await fixture(t,{prewarm:true,canRecognize:id=>id===senseAsr,
    speech:({language})=>{
      speakers.push(language);
      return {ready:Promise.resolve({}),close(){}};
    }});
  assert.deepEqual(speakers,['ja']);
  await f.json('check',f.auth);
  assert.equal(f.workers.length,0);
  await f.json('warm',{...f.auth,revision:1,language:'ja'});
  await f.json('warm',{...f.auth,revision:1,language:'ja'});
  assert.deepEqual(speakers,['ja']);
  assert.equal(f.workers.length,1);
  assert.equal(f.inputs.length,0);
  f.instance.stop();
  assert(f.workers[0].closed);
  assert.deepEqual(f.commits,[]);
});
test('the invitation pins its CPU decoder and timing through check, warm and answer, ignoring client overrides',async t=>{
  for(const [model,language,ms] of [[qwenAsr,'zh',420],[senseAsr,'auto',820],[senseAsr,'zh',600]]){
    const saved=ms===600?{}:{asrModel:model,senseLanguage:language,asrPauseMs:ms};
    const checks=[],started=[];
    const f=await fixture(t,{
      callTuning:()=>({...saved,topicsEnabled:false}),
      canRecognize:id=>{checks.push(id);return id===model;},
      recognizer:opts=>{
        started.push([opts.model,opts.senseLanguage]);
        return {ready:Promise.resolve(),close(){}};
      }
    });
    Object.assign(saved,{asrModel:model===senseAsr?qwenAsr:senseAsr,senseLanguage:language==='zh'?'auto':'zh',asrPauseMs:1600});
    Object.assign(f.auth,saved);Object.assign(f.request,saved);
    const result=await f.json('check',f.auth);
    assert(result.asrReady);
    assert.equal(result.asrPauseMs,ms);
    assert.equal(!!result.autoPause,ms===600);
    assert(!Object.hasOwn(result,'senseLanguage'));
    assert(!Object.hasOwn(result,'asrModel'));
    await f.start(false);
    await f.play();
    assert(checks.length>=3&&checks.every(v=>v===model));
    assert.deepEqual(started,[[model,language]]);
    f.instance.stop();
  }
});

test('固定时间与自动断句独立保存，发出邀请后切换开关只影响下次拨打',async t=>{
  for(const [saved,enabled,expected] of [[920,true,600],[600,false,600],[920,false,920]]){
    let automatic=enabled;
    const f=await fixture(t,{callTuning:()=>({asrPauseMs:saved}),autoPause:()=>automatic});
    automatic=!enabled;
    const result=await f.json('check',{...f.auth,autoPause:!enabled,asrPauseMs:480});
    assert.equal(!!result.autoPause,enabled);assert.equal(result.asrPauseMs,expected);
    f.instance.stop();
  }
});

test('missing Qwen cannot silently select the installed SenseVoice decoder',async t=>{
  let speakers=0;
  const f=await fixture(t,{prewarm:true,callTuning:()=>({asrModel:qwenAsr}),canRecognize:id=>id===senseAsr,
    speech:()=>{speakers++;return {ready:Promise.resolve({}),close(){}};}});
  const check=await f.json('check',f.auth);
  assert.equal(check.asrReady,false);
  assert(check.hybrid&&!check.chinese);
  assert.equal((await f.post('warm',{...f.auth,language:'ja'})).status,503);
  assert.equal((await f.post('session',f.request)).status,503);
  assert.equal(f.workers.length,0);
  assert.equal(speakers,0);
});

test('a missing ASR component or TTS engine cannot route a local call to Live or an API',async t=>{
  const f=await fixture(t,{canRecognize:()=>false,available:()=>false});
  const check=await f.json('check',f.auth);
  assert(check.subscription&&check.localAsr&&!check.asrReady&&!check.hybrid&&!check.chinese);
  for(const mode of ['native','vc','live-ja','deep',''])assert.equal((await f.post('session',{...f.request,mode})).status,400);
  assert.equal((await f.post('session',{...f.request,localAsr:false})).status,400);
  assert.equal((await f.post('session',{...f.request,sdp:'invalid'})).status,400);
  assert.equal((await f.post('warm',{...f.auth,language:'native'})).status,400);
  assert.equal((await f.post('warm',{...f.auth,language:'zh'})).status,503);
  assert.equal((await f.post('session',f.request)).status,503);
  assert.equal(f.workers.length,0);
});
test('local session accepts only encrypted microphone input, authenticates each fragment and saves played answers',async t=>{
  const f=await fixture(t);
  const check=await f.json('check',f.auth);
  assert(check.localAsr&&check.asrReady&&check.hybrid&&!check.chinese);
  assert.equal(check.preferred,'ja');
  assert.equal((await f.post('listen')).status,403);
  await f.start();
  await f.play();
  assert.equal((await f.post('action',{action:'camera',on:true,version:1})).status,403);
  assert.equal((await f.post('topic')).status,403);
  const x=await f.packet(1,1,true);
  assert.equal((await f.post('listen',{...x,control:token()})).status,403);
  assert(!(await f.json('listen',{...x,more:false})).accepted);
  assert(!(await f.json('listen',{...x,packet:{iv:'',box:''}})).accepted);
  assert(!await f.hear(1,1,false,Buffer.alloc(4001)));
  assert(!await f.hear(1,1,false,Buffer.alloc(64)));
  assert.equal(f.inputs.length,0);
  f.words.push('要不要和我','一起去海边玩？','','那明天几点去？');
  assert((await f.json('listen',x)).accepted);
  assert(!(await f.json('listen',x)).accepted);
  assert.equal(f.inputs.length,1);
  assert(f.inputs[0].every(x=>x===0),'PCM cleared after decoding');
  assert.equal(f.asked.length,0);
  assert(await f.hear(2,1));
  const answer=await f.play();
  assert.equal(f.asked[0].question,'要不要和我一起去海边玩？');
  assert.equal(f.asked[0].frame,null);
  assert.equal(f.asked[0].subscriptionView,undefined);
  assert(await f.hear(3));
  assert.equal(f.asked.length,1);
  assert(await f.hear(4));
  const m=await f.next('speak');
  await f.ack(m.id,'skipped');
  assert.deepEqual(f.asked[1].history,[{user:f.asked[0].question,assistant:answer.zh}]);
  assert.equal(f.commits.length,0);
  f.instance.stop();
  assert(f.workers[0].closed);
  assert.deepEqual(f.commits,[[{user:f.asked[0].question,assistant:answer.zh}]]);
});
test('手机重试丢失的确认时，仅相同的加密请求能复用一次原结果，模型和记忆只提交一次',async t=>{
  const f=await fixture(t);
  const session=await f.start();
  assert.equal(session.micRetry,true);await f.play();
  const first={...await f.packet(1),retryable:true};
  f.words.push('今天去海边吗？');
  assert.equal((await f.json('listen',first)).accepted,true);
  assert.equal((await f.json('listen',{...await f.packet(1),retryable:true})).accepted,false);
  assert.equal((await f.json('listen',{...first,more:true})).accepted,false);
  assert.equal((await f.json('listen',{...first,retryable:false})).accepted,false);
  assert.equal((await f.json('listen',first)).accepted,true);
  assert.equal((await f.json('listen',first)).accepted,false);
  const answer=await f.play();
  assert.equal(f.inputs.length,1);
  assert.deepEqual(f.asked.map(r=>r.question),['今天去海边吗？']);
  f.instance.stop();
  assert.deepEqual(f.commits,[[{user:'今天去海边吗？',assistant:answer.zh}]]);
});

test('上行补发与识别重叠时共用同一个结果，识别失败、过期和挂断均不补答',async()=>{
  for(const mode of ['ok','error','expired','closed']){
    const d=Promise.withResolvers(),ctl=new AbortController();
    let clock=1000,decoded=0,heard=0;
    const s=localSession({signal:ctl.signal,now:()=>clock,onClosed(){},
      recognizer:{recognize(){decoded++;return d.promise;},close(){}},
      hybrid:{listen(){heard++;},stop(){}}});
    const box={openAudio:async()=>Buffer.alloc(12000,5)};
    const data={seq:1,phrase:1,more:false,packet:{iv:'a'.repeat(16),box:'test'},retryable:true};
    const first=s.hear(data,box);await wait(1);
    clock+=mode==='expired'?6001:200;
    const second=s.hear(data,box);
    if(mode==='closed')s.close();
    if(mode==='error')d.reject(Error('asr'));else d.resolve('听到了吗');
    assert.equal(await first,['ok','expired'].includes(mode));
    assert.equal(await second,mode==='ok');
    assert.equal(decoded,1);assert.equal(heard,['ok','expired'].includes(mode)?1:0);
    s.close();
  }
});

test('长句缺首段、缺中段或上一段识别失败时不将残句交给模型，下句话仍可接通',async t=>{
  const f=await fixture(t);
  await f.start();await f.play();
  f.words.push('我不','今天去海边吗？');
  assert.equal(await f.hear(2,1),false);
  assert.equal(await f.hear(3,3,true),true);
  assert.equal(await f.hear(5,3),false);
  assert.equal(f.inputs.length,1);
  const recognize=f.workers[0].recognize;
  f.workers[0].recognize=async()=>{throw Error('asr');};
  assert.equal(await f.hear(6,6,true),false);
  f.workers[0].recognize=recognize;
  assert.equal(await f.hear(7,6),false);
  assert.equal(f.asked.length,0);
  assert.equal(await f.hear(8),true);
  const result=await f.play();
  assert.deepEqual(f.asked.map(r=>r.question),['今天去海边吗？']);
  f.instance.stop();
  assert.deepEqual(f.commits,[[{user:'今天去海边吗？',assistant:result.zh}]]);
});
test('DeepSeek 本地日语通话按邀请固定字幕，原文模式保留内部双语校验和中文记忆',async t=>{
  for(const original of [false,true]){
    const settings={captionModel:original?'off':'auto'};
    const f=await fixture(t,{subscription:false,localService:'deepseek',callTuning:()=>settings});
    settings.captionModel=original?'auto':'off';
    f.request.captionModel=settings.captionModel;
    await f.start();
    assert.equal((await f.play()).zh,original?'もしもし。……ふふ、待ってたよ。':'喂？……呵呵，等你呢。');
    f.words.push('出门玩吗？','几点出发？');
    assert(await f.hear(1));
    const answer=await f.play();
    assert.equal(answer.zh,original?'いいよ、海に行こう。':'好啊，去海边吧。');
    if(original)assert.doesNotMatch(JSON.stringify(answer),/好啊，去海边吧/);
    assert(await f.hear(2));
    const reply=await f.next('speak');
    await f.ack(reply.id,'skipped');
    const played=[{user:'出门玩吗？',assistant:'好啊，去海边吧。'}];
    assert.deepEqual(f.asked[1].history,played);
    assert.deepEqual(f.asked[1].callTimeline,played);
    f.instance.stop();assert.deepEqual(f.commits,[played]);
  }
});
test('local ASR keeps one caption through a cancelled draft, fresh deltas and one remembered reply',async t=>{
  const asked=[];
  const f=await fixture(t,{delegate:async opts=>{
    asked.push(opts);
    if(asked.length===1)await new Promise(resolve=>opts.signal.addEventListener('abort',resolve,{once:true}));
    return {out:'好啊，去海边吧。',ja:'いいよ、海に行こう。',tone:'warm'};
  }});
  await f.start();await f.play();
  const first='我在想，',second='要不要一起去海边？';
  f.words.push(first,second,second);
  assert(await f.hear(1));
  const a=await f.next('listening');
  await f.next('thinking');
  assert(await f.hear(2));
  const b=await f.next('listening');
  assert(Number.isSafeInteger(a.utterance)&&a.utterance>0);
  assert.equal(b.utterance,a.utterance);
  assert.equal(b.heard,first+second);assert.equal(b.delta,second);
  assert(asked[0].signal.aborted);
  await f.play();
  assert(await f.hear(3));
  const c=await f.next('listening');
  assert(c.utterance>b.utterance);
  assert.equal(c.heard,second);
  await f.play();f.instance.stop();
  assert.deepEqual(f.commits[0].map(r=>r.user),[first+second,second]);
});
test('subscription timeout after a subtitle never reaches TTS and a synthesis failure stays distinct',async t=>{
  const failures=['timeout','connection'];
  const audio={duration:320,fmt:'wav',sound:'YQ=='};
  let renders=0;
  const f=await fixture(t,{
    delegate:async()=>{
      if(failures.length)throw Object.assign(Error('private proxy address'),{subscription:failures.shift()});
      return {out:'听得见。',ja:'聞こえるよ。',tone:'warm'};
    },
    speech:()=>({ready:Promise.resolve(audio),close(){},async speak(){
      if(++renders===1)throw Error('private voice path');
      return audio;
    }})
  });
  await f.start(false);await f.play();
  for(const [i,kind] of ['subscription-timeout','subscription-connection','voice'].entries()){
    const question=['你在听吗？','现在能听到吗？','再试一次。'][i];
    f.words.push(question);
    assert(await f.hear(i+1));
    assert.equal((await f.next('listening')).heard,question);
    const result=await f.next('error');
    assert.equal(result.kind,kind);
    assert.equal(renders,kind==='voice'?1:0);
    assert.doesNotMatch(JSON.stringify(result),/private/);
  }
  f.words.push('那这次呢？');
  assert(await f.hear(4));
  assert.equal((await f.play()).zh,'听得见。');
  f.instance.stop();
  assert.deepEqual(f.commits,[]);
});
test('local model failures stay distinct from speech recognition failures',async t=>{
  const issues=[401,402,403,404,429];
  const f=await fixture(t,{subscription:false,localService:'deepseek',
    delegate:async()=>{throw Object.assign(Error('private test detail'),{http:issues.shift()});}});
  await f.start(false);await f.play();
  for(const [seq,kind] of ['access','balance','access','model','rate'].entries()){
    f.words.push('这是第'+seq+'次测试。');
    assert(await f.hear(seq+1));
    const result=await f.next('error');
    assert.equal(result.kind,'api-'+kind);
    assert.doesNotMatch(JSON.stringify(result),/private test detail/);
  }
  assert.equal((await f.post('end')).status,200);
});

test('DeepSeek accepts short answers immediately after a failed reply or voice and remembers only played turns',async t=>{
  const sound={duration:350,fmt:'wav',sound:'YQ=='};
  const f=await fixture(t,{subscription:false,localService:'deepseek',
    delegate:async opts=>{
      f.asked.push(opts);
      if(opts.question==='我们去看海吗？')throw Error('private test detail');
      if(opts.question==='明天呢？')return {};
      if(opts.question==='带上帽子吧。')return {out:'没问题。',ja:'もちろん。',tone:'warm'};
      return {out:'我在听。',ja:'聞いてるよ。',tone:'soft'};
    },
    speech:()=>({ready:Promise.resolve(sound),close(){},async speak(line){
      if(line==='もちろん。')throw Error('private synthesis detail');
      return sound;
    }})});
  await f.start();await f.play();
  const played=[];
  let seq=0;
  for(const [failed,short,voice] of [['我们去看海吗？','嗯。',false],['明天呢？','好。',false],['带上帽子吧。','你说。',true]]){
    f.words.push(failed,short);
    assert(await f.hear(++seq));
    const error=await f.next('error');
    assert.ok(error.kind);
    assert.equal(error.kind==='voice',voice);
    assert.doesNotMatch(JSON.stringify(error),/private|detail/);
    // These are acknowledgements during playback, but here nothing is playing.
    assert(await f.hear(++seq));
    const spoken=await f.play();
    const {question,history}=f.asked.at(-1);
    assert.equal(question,short);
    assert.deepEqual(history,played);
    played.push({user:short,assistant:spoken.zh});
  }
  assert.equal(f.workers.length,1);
  f.instance.stop();
  assert.deepEqual(f.commits,[played]);
});

for(const service of ['subscription','deepseek','api','custom']){
test(service+' local ASR accepts only an active view and disabling memory still permits in-call context',async t=>{
  const f=await fixture(t,{subscription:service==='subscription',localService:service});
  const info=await f.json('check',f.auth);
  assert.equal(info.localService,service);assert.equal(!!info.subscription,service==='subscription');
  assert.equal(info.localAsr,true);assert.equal(info.preferred,'ja');
  assert.deepEqual(info.sightTiming,{activeMs:2500,idleMs:6000});
  assert.equal((await f.post('session',{...f.request,sdp:'no native peer'})).status,400);
  await f.start(false);await f.play();
  const ticket=token(),version=1;
  const jpg=Buffer.concat([Buffer.from([255,216,255]),Buffer.alloc(200),Buffer.from([255,217])]);
  const frame={ticket,version,packet:await f.seal('sight:1:'+ticket,jpg)};
  assert(!(await f.json('frame',frame)).accepted);
  assert((await f.json('view',{version,on:true,screen:true})).accepted);
  assert((await f.json('frame',frame)).accepted);
  f.words.push('我屏幕上有什么？','那我们什么时候出发？');
  assert(await f.hear(1));await f.play();
  assert.equal(f.asked[0].subscriptionView,'有一枚贝壳。');
  assert(f.asked[0].screen&&!f.asked[0].frame);
  assert((await f.json('view',{version:2,on:false})).accepted);
  assert(!(await f.json('frame',frame)).accepted);
  assert(await f.hear(2));await f.play();
  assert.equal(f.asked[1].history.length,1);
  assert(!f.asked[1].subscriptionView&&!f.asked[1].screen);
  // The eighth reply should still see the opening turn, even without
  // post-call storage. The old screen description is not a transcript line.
  f.words.push('我想坐火车去。','周末人多吗？','带上相机吧。','拍个日落怎么样？','想去捡贝壳。','开头我问了什么？');
  for(let seq=3;seq<=8;seq++){assert(await f.hear(seq));await f.play();}
  const last=f.asked.at(-1);
  assert.equal(last.history.length,7);
  assert.deepEqual(last.callTimeline,last.history);
  assert.equal(last.callTimeline[0].user,'我屏幕上有什么？');
  assert.doesNotMatch(JSON.stringify(last.callTimeline),/有一枚贝壳/);
  assert.equal(f.asked[0].callContext,last.callContext);
  assert.equal(typeof last.subscriptionPhone?.send,service==='subscription'?'function':'undefined');
  assert.equal(f.asked[0].subscriptionPhone,last.subscriptionPhone);
  assert.deepEqual(last.callContext,{notes:[],turns:[]});
  assert.equal((await f.post('end')).status,200);
  await wait(180);
  assert.equal(f.instance.phase,'idle');assert(f.workers[0].closed);
  assert.deepEqual(f.commits,[]);
});
}

test('closing a local session cancels an in-flight recognition result without committing any transcript',async()=>{
  const ac=new AbortController(),work=Promise.withResolvers(),input=Buffer.alloc(3600,4);
  let closed=0,accepted=0,turns;
  const s=localSession({signal:ac.signal,remember:false,onClosed:r=>turns=r.turns,
    recognizer:{recognize:()=>work.promise,close:()=>closed++},
    hybrid:{resume:()=>assert.fail('memory off'),stop(){},listen(){accepted++;}}});
  const box={openAudio:async()=>input},packet={seq:1,phrase:1,more:false};
  const first=s.hear(packet,box);
  await Promise.resolve();
  assert.equal(await s.hear(packet,box),false);
  ac.abort();s.close();s.close();work.resolve('去海边吗？');
  assert.equal(await first,false);assert.equal(closed,1);
  assert.deepEqual(turns,[]);assert.equal(accepted,0);assert(input.every(b=>b===0));
});

test('a subscription call with API chat retrieves a past conversation, uses the reply model and never sends raw audio or screen data',async t=>{
  installCompanion({id:'c'.repeat(32),name:'小霁',personality:'测试银龙',voiceStyle:'轻快',
    chatSource:'api',callSource:'subscription',localAsr:true,subscriptionChatModel:'reply-model',subscriptionChatEffort:'medium',
    subscriptionCallModel:'picture-model',subscriptionCallEffort:'low'});
  const tasks=[];
  t.mock.method(CodexSession.prototype,'start',async function(){this.threadId='offline';});
  t.mock.method(CodexSession.prototype,'rpc',async function(method,params){
    if(method==='thread/start'){
      this.choice=params.model;
      this.personality=params.developerInstructions;
      return {model:params.model,thread:{ephemeral:true,id:'offline'},sandbox:{type:'readOnly'}};
    }
    assert.equal(method,'turn/start');
    tasks.push({model:this.choice,instructions:this.personality,params});
    const text=JSON.stringify({out:'在书店呀。',ja:'本屋だよ。',tone:'warm',searchQuery:''});
    this.emit('notice','turn/completed',{turn:{status:'completed',items:[{type:'agentMessage',text}]}});
    return {};
  });
  const turns=[{user:'我的蓝伞落在书店了。',assistant:'那就去书店找。'},
    ...Array.from({length:240},(_,i)=>({user:'第'+i+'天的旅行，山坡上的花开了。',assistant:'带上相机吧。'})),
    {user:'密码是极光山丘',assistant:'好。'}];
  let hooks,saved;
  const bot=createDialogue({owner:'fixture',report:()=>{},
    openStorage:()=>({load:()=>saved??{...initial(Date.now()),turns,notes:[],webMode:'off'},save(next){saved=structuredClone(next);}}),
    send:()=>assert.fail('unexpected QQ message'),search:()=>assert.fail('unexpected web search'),
    voiceFactory:h=>{hooks=h;return {stop(){}};},recall:createRecall({loadEncoder:async()=>{throw Error('no BGE');}}),
    ask:(history,line,ctx)=>answer('',history,line,ctx)});
  bot.localReady('paused');t.after(()=>bot.disconnect());
  assert.equal(bot.configure('captionModel','gpt-6-luna'),'invalid');
  for(const choice of ['off','auto','off']){
    assert.equal(bot.configure('captionModel',choice),'ok');
    assert.equal(hooks.callTuning().captionModel,choice);
    assert.equal(saved.captionModel,choice);
  }
  bot.disconnect();bot.localReady('paused');
  assert.equal(hooks.callTuning().captionModel,'off');
  const delegate=forCall(hooks.delegate);
  const opts={question:'还记得我的蓝伞落在哪里了吗？',history:[],alive:()=>true,hybrid:true,language:'ja',
    subscriptionView:'画面中央有一块橙色的牌子。',screen:true};
  const result=await delegate(opts);
  assert.equal(result.out,'在书店呀。');
  assert.equal(tasks[0].model,'reply-model');
  assert.equal(tasks[0].params.effort,'medium');
  assert.match(tasks[0].instructions,/测试银龙/);
  assert.equal(tasks[0].params.input.length,1);
  const text=tasks[0].params.input[0].text;
  assert.match(text,/橙色的牌子/);
  assert.match(text,/相关旧对话摘录.*蓝伞落在书店/);
  assert.match(text,/第239天/);
  assert.doesNotMatch(text,/极光山丘|data:audio|data:image|第1天/);
  const ctx=await hooks.readContext();
  await delegate({...opts,question:'',proactive:true,topicContext:ctx});
  assert.equal(tasks[1].model,'reply-model');
  assert.match(tasks[1].params.input[0].text,/橙色的牌子/);
  await delegate({...opts,subscriptionView:'',screen:false,question:'',proactive:true,audioOnly:true,topicContext:ctx});
  assert.equal(tasks[2].model,'reply-model');
  assert.doesNotMatch(tasks[2].params.input[0].text,/橙色的牌子/);
});
