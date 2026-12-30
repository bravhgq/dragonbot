import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';

const file=name=>readFileSync(new URL('../../web/call/'+name,import.meta.url),'utf8');
const client=file('live-client.js');
const handlers=client.slice(client.indexOf('function stopReply('),client.indexOf('async function pollLocal('));
const decode=client.slice(client.indexOf('function bytes64('),client.indexOf('const aad='));
const tick=()=>new Promise(resolve=>setImmediate(resolve));
const chunk=(ms,value=1234)=>{
  const samples=Buffer.alloc(ms*48);
  samples.writeInt16LE(value);
  return samples.toString('base64');
};

test('本地 PCM 校验后提前请求下一包，丢包或处理失败按已确认游标重试',async()=>{
  const poll=client.slice(client.indexOf('async function pollLocal('),client.indexOf('async function pollReactions('));
  const order=[];
  let attempts=0;
  const env={window:{},serial:1,mode:()=>'active',hybrid:true,localAsr:true,control:'test',rx:0,relayKey:{},TextDecoder,
    bytes64:v=>v,aad:v=>v,pendingRead:null,
    setTimeout:fn=>fn(),voiceStatus(){},finish:()=>assert.fail('unexpected end'),
    async post(path,{after}){
      assert.equal(path,'next');
      order.push('read'+after);
      if(++attempts===1)throw Error('network');
      if(attempts>6)throw Object.assign(Error('loop'),{status:403});
      env.pendingRead={abort(){order.push('cancel');}};
      return {seq:after+1,packet:{box:after+1}};
    },
    crypto:{subtle:{async decrypt(opts,_key,id){
      assert.equal(opts.additionalData,'reply:'+id);order.push('verify'+id);
      if(attempts===2)throw Error('bad packet');
      return Buffer.from(JSON.stringify({type:'pcm',id,done:id===2}));
    }}},
    handleLocal({id}){
      order.push('process'+id);
      if(attempts===4)throw Error('retry');
      if(id===2)env.hybrid=false;
    }};
  await runInNewContext(poll+'\npollLocal(1)',env);
  assert.equal(env.rx,2);
  assert.deepEqual(order,['read0','read0','verify1','read0','verify1','read1','process1','cancel',
    'read0','verify1','read1','process1','verify2','process2']);
});

test('新版手机协商二进制，损坏包或响应头异常时同游标退回 JSON，旧播放器不协商',async()=>{
  const poll=client.slice(client.indexOf('async function readAudioPacket('),client.indexOf('async function pollReactions('));
  const post=client.slice(client.indexOf('async function post('),client.indexOf('function removeHash('));
  for(const kind of ['type','size','data','truncated','old']){
    const requests=[],spoken=[],backoff=[];
    const env={window:{AstraBreeze:kind==='old'?{}:{audioVersion:1}},serial:1,mode:()=>'active',
      hybrid:true,localAsr:true,control:'test',rx:4,relayKey:{},TextDecoder,Response,AbortController,
      bytes64:v=>v,aad:v=>v,pendingRead:null,voiceStatus(){},finish:()=>assert.fail('unexpected end'),
      setTimeout:(fn,ms)=>{if(ms<3000){backoff.push(ms);fn();}},clearTimeout(){},
      async fetch(url,{body}){
        const {audioVersion,after}=JSON.parse(body);
        requests.push([after,audioVersion]);
        if(requests.length>2)return new Response(null,{status:403});
        if(audioVersion){
          const headers={'content-type':kind==='type'?'text/plain':'Application/Octet-Stream; charset=utf-8'};
          if(kind==='size')headers['content-length']='2600000';
          if(kind==='truncated')return new Response(new ReadableStream({start(c){c.error(TypeError('terminated'));}}),{headers});
          return new Response(new Uint8Array(8),{headers});
        }
        return Response.json({seq:5,packet:{box:5}});
      },
      crypto:{subtle:{async decrypt(){return Buffer.from('{"id":"b","type":"speak"}');}}},
      handleLocal({id}){spoken.push(id);env.hybrid=false;}};
    await runInNewContext(post+poll+'\npollLocal(1)',env);
    assert.deepEqual(requests,kind==='old'?[[4,undefined]]:[[4,1],[4,undefined]]);
    assert.deepEqual(spoken,['b']);assert.equal(env.rx,5);assert.deepEqual(backoff,[]);
  }
});

function phone({state='running',ack={accepted:true}}={}){
  const nodes=[],events=[],taps=[],meters=[],captions=[],animation=[],stats=[];
  const ctx={
    state,currentTime:0,destination:{},
    async resume(){},
    addEventListener(_,fn){this.listener=fn;},
    removeEventListener(_,fn){assert.equal(this.listener,fn);this.listener=null;},
    async decodeAudioData(){return {duration:.24};},
    createGain(){
      const ramp=[];
      return {connect(){},disconnect(){this.off=true;},ramp,gain:{value:1,cancelScheduledValues(){},
        setValueAtTime:(v,t)=>ramp.push([v,t]),linearRampToValueAtTime:(v,t)=>ramp.push([v,t])}};
    },
    createBuffer(channels,n,rate){
      assert.equal(channels,1);assert.equal(rate,48000);
      const data=new Float32Array(n);
      return {data,duration:n/rate,getChannelData:()=>data};
    },
    createBufferSource(){return {
      connect(bus){this.bus=bus;},disconnect(){this.off=true;},stop(at){this.stopped=true;this.stopAt=at;},
      start(at=ctx.currentTime){this.at=at;nodes.push(this);}
    };}
  };
  let valid=true;
  const env={window:{},ctx,atob,Uint8Array,mode:()=>'active',serial:1,acceptedEnd:-1,
    liveCue:null,liveLocal:true,localAsr:false,localPending:null,localAudio:null,playingId:'',topicBusy:false,
    actor:{phase(){},speak:m=>animation.push(m.id)},recorder:{tap:n=>taps.push(n)},observeVoice:n=>meters.push(n),
    topics:{valid:()=>valid,speaking(){},finished(){},caller(){}},subtitles:{phrase:id=>captions.push(id)},
    show:(_,on)=>{env.button=on;},voiceStatus:s=>{env.hint=s;},console:{warn(){},debug:(_,s)=>stats.push(s)},
    performance:{now:()=>ctx.currentTime*1000},
    async action({action,id}){events.push([action,id]);return action==='began'?ack:{accepted:true};}};
  const handle=runInNewContext(file('live-breeze.js')+decode+handlers+'\nhandleLocal',env);
  const send=(offset,chunks,done=false,id='a')=>handle({type:'pcm',id,end:100,zh:'测试',offset,chunks,done},1);
  function advance(t){
    ctx.currentTime=t;
    for(const n of nodes)if(!n.ended&&(n.stopAt??n.at+n.buffer.duration)<=t){
      n.ended=true;n.onended?.();
    }
  }
  return {send,handle,advance,nodes,ctx,events,stats,captions,animation,taps,meters,env,expire:()=>{valid=false;}};
}

test('二进制首包、JSON 续包和空尾包衔接，整句只解码净音频',async()=>{
  const f=phone(),bytes=ms=>new Uint8Array(Buffer.from(chunk(ms),'base64'));
  assert.equal(f.env.window.AstraBreeze.audioVersion,1);
  f.send(0,[bytes(160),bytes(80)]);f.send(2,[chunk(120)]);f.send(3,[],true);
  assert.equal(f.nodes[0].buffer.data[0],1234/32768);
  assert.equal(f.nodes[1].at,f.nodes[0].at+.24);
  f.advance(.5);await tick();
  assert.deepEqual(f.events,[['began','a'],['played','a']]);
  const g=phone(),sound=bytes(240);
  let decoded;
  g.ctx.decodeAudioData=async raw=>{decoded=raw;return {duration:.24};};
  g.handle({id:'s',type:'speak',sound,end:1},1);await tick();g.advance(.5);await tick();
  assert.equal(decoded,sound.buffer);assert.deepEqual(g.events,[['began','s'],['played','s']]);
});

test('Breeze plays before EOF, queues contiguous PCM and acknowledges the drained clip after began',async()=>{
  const {promise,resolve}=Promise.withResolvers();
  const f=phone({ack:promise});
  f.send(0,[chunk(80),chunk(80)]);
  assert.equal(f.nodes.length,0);
  f.advance(.04);f.send(2,[chunk(80)]);
  assert.deepEqual(f.events,[['began','a']]);
  assert.equal(f.nodes[0].buffer.data[0],1234/32768);
  f.send(2,[chunk(80),chunk(160,-1234)],true);
  const [a,b]=f.nodes;
  assert.equal(a.at,.04+.016);assert.equal(a.buffer.duration,.24);
  assert.equal(b.at,a.at+a.buffer.duration);assert.equal(b.buffer.data[0],-617/32768);
  assert.equal(b.buffer.data[1],-1234/32768);
  assert.equal(a.bus,b.bus);
  assert.deepEqual(f.taps,[a.bus]);assert.deepEqual(f.meters,[a.bus]);
  assert.deepEqual(f.captions,['a']);assert.deepEqual(f.animation,['a']);
  f.advance(.5);await tick();assert.equal(f.events.length,1);
  resolve({accepted:true});await tick();
  assert.deepEqual(f.events,[['began','a'],['played','a']]);
  assert.equal(f.stats[0].startMs,40);assert.equal(f.stats[0].underruns,0);
  assert.ok(a.bus.off);assert.equal(f.ctx.listener,null);
});

test('Breeze refills after a gap, waits for a late empty EOF and increases its next buffer',async()=>{
  const f=phone();
  f.send(0,[chunk(240)]);f.advance(.35);
  f.send(1,[chunk(160)]);assert.equal(f.nodes.length,1);
  f.advance(.4);f.send(2,[chunk(160)]);assert.equal(f.nodes[1].at,.4+.016);
  assert.equal(f.nodes[1].buffer.data[0],0);
  f.advance(.8);await tick();assert.equal(f.events.length,1);
  f.send(3,[],true);await tick();
  assert.equal(f.events.at(-1)[0],'played');
  assert.equal(f.stats[0].gapMs,160);assert.equal(f.stats[0].underruns,1);
  f.send(0,[chunk(240)],false,'b');assert.equal(f.nodes.length,2);
  f.send(1,[],true,'b');assert.equal(f.nodes.length,3);
});

test('Breeze interruption retires all sources and ignores late chunks, callbacks and acknowledgements',async()=>{
  for(const type of ['listening','thinking','rendering','error','idle']){
    const {promise,resolve}=Promise.withResolvers(),f=phone({ack:promise});
    f.send(0,[chunk(240)]);f.send(1,[chunk(160)],true);
    const late=f.nodes[1].onended;
    f.handle({type,kind:'voice'},1);
    assert.ok(f.nodes.every(n=>n.stopAt===.005));
    assert.deepEqual(f.nodes[0].bus.ramp,[[1,0],[0,.005]]);
    assert.ok(!f.nodes[0].bus.off);
    f.send(0,[chunk(240)],false,'b');
    late();f.send(2,[],true);resolve({accepted:true});f.advance(.006);await tick();
    assert.ok(f.nodes[0].bus.off&&!f.nodes[2].bus.off);
    assert.deepEqual(f.events,[['began','a'],['began','b']]);
    assert.equal(f.env.playingId,'b');
  }
});

test('本地起声只降音，识别否决后恢复音量，确认打断时从当前电平淡出',async()=>{
  for(const streaming of [true,false]){
    const f=phone();
    Object.assign(f.env,{localAsr:true,liveLocal:false,micBridge:{talking:false}});
    if(streaming)f.send(0,[chunk(500)]);
    else f.handle({type:'speak',id:'a',end:1,sound:chunk(500)},1);
    await tick();
    const node=f.nodes[0],bus=node.bus;
    f.env.duckSpeech(true);
    assert.deepEqual(bus.ramp,[[1,0],[.32,.035]]);
    bus.gain.value=.32;
    f.advance(.05);f.env.duckSpeech(false);
    assert.deepEqual(bus.ramp.at(-1),[1,.05+.28]);
    assert.equal(node.stopped,undefined);
    assert.deepEqual(f.events,[['began','a']]);
    f.handle({type:'listening'},1);
    assert.deepEqual(bus.ramp.slice(-2),[[.32,.05],[0,.05+.005]]);
    assert.equal(node.stopAt,.05+.005);
    assert.deepEqual(f.events,[['began','a']]);
  }
});

test('whole Breeze fades on interruption without a played ack, a suspended graph releases immediately',async()=>{
  const f=phone();
  f.handle({type:'speak',id:'whole',end:1,sound:chunk(240),breeze:true},1);await tick();
  f.advance(.12);
  f.handle({type:'listening'},1);
  const node=f.nodes[0];
  assert.deepEqual(node.bus.ramp,[[1,.12],[0,.125]]);
  assert.equal(node.stopAt,.125);
  f.advance(.25);await tick();
  assert.ok(node.off&&node.bus.off);
  assert.deepEqual(f.events,[['began','whole']]);

  const g=phone();
  g.send(0,[chunk(240)]);
  g.ctx.state='suspended';
  g.handle({type:'listening'},1);
  assert.ok(g.nodes[0].bus.off);
  assert.deepEqual(g.nodes[0].bus.ramp,[]);
});

test('whole Breeze discards stale playback and waits for began before reporting played',async()=>{
  const m={type:'speak',id:'whole',end:1,sound:chunk(240),breeze:true};
  for(const type of ['thinking','rendering','idle','error']){
    const f=phone();
    f.handle(m,1);await tick();
    f.handle({type,kind:'voice'},1);f.advance(.28);await tick();
    assert.ok(f.nodes[0].stopped&&f.nodes[0].bus.off);
    assert.deepEqual(f.events,[['began','whole']]);
  }
  const decoding=phone();
  decoding.handle(m,1);decoding.handle({type:'thinking'},1);await tick();
  assert.equal(decoding.nodes.length,0);
  for(const accepted of [false,true]){
    const {promise,resolve}=Promise.withResolvers(),f=phone({ack:promise});
    f.handle(m,1);await tick();f.advance(.26);await tick();
    assert.deepEqual(f.events,[['began','whole']]);
    resolve({accepted});await tick();
    assert.deepEqual(f.events,[['began','whole'],[accepted?'played':'skipped','whole']]);
    assert.ok(f.nodes[0].bus.off);
  }
});

test('整句配音立即播放，所有线路均等待 began 确认，拒绝或重试耗尽后撤回',async()=>{
  const clip={type:'speak',id:'one',end:1,sound:chunk(240)};
  for(const route of ['live','local','fallback']){
    for(const reply of [{accepted:true},{accepted:false},null]){
      const ack=Promise.withResolvers(),f=phone({ack:ack.promise});
      Object.assign(f.env,{liveLocal:route!=='local',localAsr:route==='local',micBridge:{talking:false}});
      if(route==='fallback')delete f.env.window.AstraBreeze;
      f.handle(clip,1);await tick();
      assert.equal(f.nodes.length,1);
      assert.equal(f.nodes[0].at,0);
      f.advance(.25);await tick();
      assert.deepEqual(f.events,[['began','one']]);
      assert.ok(f.nodes[0].off);
      ack.resolve(reply);await tick();
      assert.deepEqual(f.events,[['began','one'],[reply?.accepted?'played':'skipped','one']]);
      assert.equal(f.env.playingId,'');assert.equal(f.env.localAudio,null);
    }
  }
});

test('整句配音丢失中间的 listening 也能停播，迟到的确认不会干扰替换音频',async()=>{
  for(const type of ['thinking','rendering','idle','error']){
    const ack=Promise.withResolvers(),f=phone({ack:ack.promise});
    const clip={type:'speak',id:'one',end:1,sound:chunk(240)};
    f.handle(clip,1);await tick();
    f.handle({type},1);f.advance(.01);
    assert.ok(f.nodes[0].stopped&&f.nodes[0].off);
    assert.equal(f.env.playingId,'');
    f.handle({...clip,id:'two'},1);await tick();
    ack.resolve({accepted:true});await tick();
    assert.equal(f.env.playingId,'two');
    f.advance(.3);await tick();
    assert.deepEqual(f.events,[['began','one'],['began','two'],['played','two']]);
  }
});

test('Breeze delays playback when suspended and checks the topic again on resume',async()=>{
  for(const expire of [false,true]){
    const f=phone({state:'suspended'});
    f.env.liveCue={id:'topic',until:100};
    f.send(0,[chunk(240)],true);assert.ok(f.env.button);assert.equal(f.nodes.length,0);
    if(expire)f.expire();
    f.ctx.state='running';f.ctx.listener();
    assert.equal(f.env.button,false);
    f.advance(.3);await tick();
    if(expire)assert.equal(f.env.hint,'');
    assert.deepEqual(f.events,expire?[['skipped','a']]:[['began','a'],['played','a']]);
  }
});

test('Breeze resumes an existing audio timeline without replaying PCM or repeating began',async()=>{
  const f=phone();
  f.send(0,[chunk(240)]);f.advance(.15);
  f.ctx.state='suspended';f.ctx.listener();
  f.send(1,[chunk(160)],true);
  assert.ok(f.env.button);assert.equal(f.nodes.length,1);
  f.ctx.state='running';f.ctx.listener();
  assert.equal(f.env.button,false);assert.equal(f.nodes[1].at,.24+.016);
  f.advance(.42);await tick();
  assert.deepEqual(f.events,[['began','a'],['played','a']]);
  assert.equal(f.stats[0].underruns,0);
});

test('Breeze ignores a slow began acknowledgement if interrupted after draining',async()=>{
  const {promise,resolve}=Promise.withResolvers(),f=phone({ack:promise});
  f.send(0,[chunk(240)],true);f.advance(.3);
  f.handle({type:'listening'},1);
  resolve({accepted:true});await tick();
  assert.deepEqual(f.events,[['began','a']]);
  assert.ok(f.nodes[0].bus.off);
});

test('Breeze starts a trimmed prefix without waiting for another frame; cleanup survives a retired source',()=>{
  const f=phone();
  f.send(0,[chunk(231)]);assert.equal(f.nodes.length,1);
  f.send(1,[chunk(80)]);
  f.nodes[0].stop=()=>{throw Error('retired')};
  f.handle({type:'idle'},1);
  f.advance(.006);
  assert.ok(f.nodes[1].stopped&&f.nodes[1].bus.off);
  assert.equal(f.ctx.listener,null);
  const closed=phone({state:'closed'});
  closed.send(0,[chunk(240)]);
  assert.deepEqual(closed.events,[['skipped','a']]);
  assert.ok(!closed.env.button);
});

test('Breeze skips invalid audio, holes and rejected began without committing playback',async()=>{
  for(const batch of [[2,[chunk(80)]],[1,['AA==']],[1,['#']],[1,[chunk(2001)]],[1,Array(300).fill(chunk(1))]]){
    const f=phone();
    f.send(0,[chunk(240)]);f.send(...batch);f.send(1,[],true);await tick();
    assert.deepEqual(f.events,[['began','a'],['skipped','a']]);
    assert.ok(f.nodes[0].stopped);
  }
  const f=phone({ack:{accepted:false}});
  f.send(0,[chunk(240)],true);f.advance(.4);await tick();
  assert.deepEqual(f.events,[['began','a'],['skipped','a']]);
});
