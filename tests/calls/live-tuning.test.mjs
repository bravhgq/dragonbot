import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {EventEmitter} from 'node:events';
import {createHash,randomBytes,webcrypto} from 'node:crypto';
import {mkdtempSync,writeFileSync,mkdirSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createDialogue} from '../../src/chat/dialogue.mjs';
import {openVault} from '../../src/memory/vault.mjs';
import {initial} from '../../src/memory/memory.mjs';
import {acceptsCallOption,automaticTranslator,captionMenu,migrateCaption,callRanges,callOptions,defaults,sessionBudget,topicPolicy} from '../../src/calls/call-options.mjs';
import {referenceCatalog,referenceFor,readVoicePaths} from '../../src/calls/voice-paths.mjs';
import {tunnelLifetime} from '../../src/calls/live-tunnel.mjs';
import {createCalls} from '../../src/calls/live.mjs';
import {createVoiceReplies} from '../../src/chat/voice-reply.mjs';

const voices=[{id:'iro'},{id:'alto'},{id:'luna'}];
const prefs={callMinutes:37,inviteMinutes:13,callTiming:true,sightActive:2.4,sightIdle:21.7,topicQuiet:7,topicInterval:23,topicCooldown:83,topicsEnabled:false,topicIdeas:true,callSound:'ja',captionModel:'gpt-6.1-terra',asrModel:'qwen3-asr-0.6b-int8',senseLanguage:'auto',asrPauseMs:780,ttsZh:'alto',ttsJa:'luna'};
function sandbox(t){
  const folder=mkdtempSync(join(tmpdir(),'astra-calls-'));
  t.after(()=>rmSync(folder,{recursive:true,force:true}));
  return folder;
}
test('Call times accept whole values and only sight intervals allow tenths, with no implicit conversions',()=>{
  assert.deepEqual(callOptions(),defaults);
  assert.deepEqual(callOptions({...prefs,ttsZh:'removed'},voices),{...prefs,ttsZh:'iro'});
  assert.deepEqual(callRanges,{callMinutes:{min:1,max:60},inviteMinutes:{min:1,max:1440},topicQuiet:{min:3,max:60},
    asrPauseMs:{min:100,max:5000,unit:'毫秒'},
    sightActive:{min:1,max:300,decimals:1},sightIdle:{min:1,max:300,decimals:1},
    topicInterval:{min:15,max:300},topicCooldown:{min:0,max:600}});
  assert.equal(defaults.sightActive,2.5);assert.equal(defaults.sightIdle,6);
  assert.equal(defaults.asrModel,'sensevoice');
  assert.equal(defaults.asrPauseMs,600);
  assert.equal(defaults.senseLanguage,'zh');
  for(const lang of ['zh','auto'])assert(acceptsCallOption('senseLanguage',lang));
  for(const lang of ['ZH','fr','ja',null,'',0,['auto'],{}]){
    assert(!acceptsCallOption('senseLanguage',lang));
    assert.equal(callOptions({senseLanguage:lang}).senseLanguage,'zh');
  }
  assert(acceptsCallOption('asrModel','sensevoice'));
  assert.equal(callOptions({asrModel:'auto'}).asrModel,'auto');
  for(const wrong of ['../qwen','qwen3-asr-1.7b',null,true,['sensevoice'],{id:'sensevoice'}]){
    assert(!acceptsCallOption('asrModel',wrong));
    assert.equal(callOptions({asrModel:wrong}).asrModel,'sensevoice');
  }
  for(const [name,{min,max,decimals}] of Object.entries(callRanges)){
    for(let value=min;value<=max;value++)assert(acceptsCallOption(name,value));
    if(decimals)for(let i=min*10;i<=max*10;i++)assert(acceptsCallOption(name,i/10));
    for(const value of [min-1,max+1,min+(decimals?0.05:0.5),NaN,Infinity,-1,9999,[],true,null,undefined,{},String(defaults[name]),[defaults[name]]]){
      assert.equal(acceptsCallOption(name,value),false);
      assert.equal(callOptions({[name]:value})[name],defaults[name]);
    }
  }
  for(const name of ['__proto__','toString','constructor','voicePath','referenceSha256'])assert(!acceptsCallOption(name,'iro',voices));
  assert(!acceptsCallOption('topicsEnabled',1));
  assert.equal(defaults.callTiming,false);
  assert.equal(defaults.topicIdeas,false);
  for(const wrong of [0,1,'true','on',null,undefined,[],{}]){
    assert(!acceptsCallOption('callTiming',wrong));
    assert.equal(callOptions({callTiming:wrong}).callTiming,false);
    assert.equal(acceptsCallOption('topicIdeas',wrong),false);
    assert.equal(topicPolicy({topicIdeas:wrong}).ideas,false);
  }
  for(const invalid of ['ja','zh','en','__proto__',null,42,[],['en'],{id:'zh'}]){
    assert(!acceptsCallOption('rvcLanguage',invalid));
    assert.deepEqual(callOptions({rvcLanguage:invalid}),defaults);
  }
  assert(!Object.hasOwn(defaults,'stopOnHide'));
  for(const wrong of [true,false,0,1,null,'false','off',{},[]]){
    assert(!acceptsCallOption('stopOnHide',wrong));
    assert.deepEqual(callOptions({stopOnHide:wrong}),defaults);
  }
  const pacing={retryMs:[30000,90000,180000],sceneGapMs:60000};
  assert.deepEqual(topicPolicy(),{enabled:true,ideas:false,quietMs:6000,intervalMs:30000,cooldownMs:30000,limit:30,...pacing});
  assert.equal(topicPolicy({topicInterval:15},3600000).limit,240);
  assert.deepEqual(topicPolicy(prefs,37*60000),{enabled:false,ideas:true,quietMs:7000,intervalMs:23000,cooldownMs:83000,limit:97,...pacing});
  assert.equal(sessionBudget(125,3600000),500);
  assert.equal(sessionBudget(250),250);
  assert.equal(tunnelLifetime(),26*60000);
  assert.equal(tunnelLifetime(60*60000),71*60000);
  assert.equal(tunnelLifetime(9000000),26*60000);
  assert.equal(tunnelLifetime(60*60000,60*60000),126*60000);
  assert.equal(tunnelLifetime(60*60000,1440*60000),1506*60000);
  assert.equal(tunnelLifetime(60*60000,1441*60000),71*60000);
  assert.equal(tunnelLifetime(60000,60000),8*60000);
  assert.equal(tunnelLifetime(60000,Infinity),12*60000);
});

test('Call settings persist by owner, survive cold starts, and stay out of prompts, messages and failed writes',async t=>{
  const root=sandbox(t),key=randomBytes(32);
  let hooks,last,fail=false;
  const start=owner=>{
    const bot=createDialogue({owner,ttsVoices:[...voices,{id:'whale',language:'zh'}],voiceFactory:input=>{hooks=input;return {stop(){}};},
      report:(_,data)=>{last=data;},send:()=>assert.fail('no QQ'),ask:()=>assert.fail('no API'),
      openStorage:id=>{
        const db=openVault(root,key,'fixture',id);
        return {load:db.load,save:value=>{if(fail)throw Error('full');db.save(value);}};
      },recall:{mode:'fixture',prune(){},search:async()=>[]}});
    assert.equal(bot.configure('callMinutes',10),'unavailable');
    bot.ready();
    return bot;
  };
  const initialTuning={...defaults,captionModel:'gpt-6-luna'};
  let bot=start('a');
  assert.deepEqual(hooks.callTuning(),initialTuning);
  assert.equal(bot.configure('asrModel','auto'),'ok');
  bot.disconnect();bot=start('a');
  assert.equal(hooks.callTuning().asrModel,'auto');
  assert.equal(hooks.autoPause(),true);
  assert.equal(bot.configure('asrPauseMs',600),'ok');
  assert.equal(hooks.autoPause(),false,'明确设置 600 毫秒也要关闭自动断句');
  assert.equal(last.asrAutoPause,false);
  assert.equal(bot.configure('asrAutoPause','true'),'invalid');
  assert.equal(bot.configure('asrPauseMs',920),'ok');
  assert.equal(bot.configure('asrAutoPause',true),'ok');
  assert.equal(last.asrAutoPause,true);
  bot.disconnect();bot=start('a');
  assert.equal(hooks.autoPause(),true);
  assert.equal(bot.configure('asrAutoPause',false),'ok');
  assert.equal(hooks.autoPause(),false);
  assert.equal(hooks.callTuning().asrPauseMs,920,'切换不应丢失固定值');
  assert.equal(bot.configure('asrAutoPause',true),'ok');
  for(const [name,value] of Object.entries(prefs))assert.equal(bot.configure(name,value),'ok');
  assert.deepEqual(hooks.callTuning(),prefs);
  for(const [name,value] of Object.entries(prefs))assert.equal(last[name],value);
  for(const id of ['../alto','alto.wav','C:\\temp\\alto.wav','other',null,'',true,1,{}]){
    assert.equal(bot.configure('ttsJa',id),'invalid');
  }
  for(const name of Object.keys(prefs))assert(!(name in await hooks.readContext()));
  bot.disconnect();assert.deepEqual(hooks.callTuning(),initialTuning);
  bot=start('b');assert.deepEqual(hooks.callTuning(),initialTuning);bot.disconnect();
  bot=start('a');assert.deepEqual(hooks.callTuning(),prefs);
  assert.equal(hooks.autoPause(),false);
  fail=true;assert.equal(bot.configure('callMinutes',1),'storage');bot.disconnect();
  fail=false;bot=start('a');assert.deepEqual(hooks.callTuning(),prefs);
  assert.equal(bot.configure('topicIdeas',false),'ok');
  assert.equal(bot.configure('callTiming',false),'ok');bot.disconnect();
  bot=start('a');assert.deepEqual(hooks.callTuning(),{...prefs,topicIdeas:false,callTiming:false});bot.disconnect();
});

test('A single-language reference cannot cross over when restoring or changing the two TTS settings',()=>{
  const catalog=[{id:'iro'},{id:'both'},{id:'sora',language:'ja'},{id:'yun',language:'zh'}];
  for(const key of ['ttsJa','ttsZh']){
    assert(acceptsCallOption(key,'both',catalog));
    assert(acceptsCallOption(key,'iro',catalog));
  }
  const current={ttsJa:'sora',ttsZh:'yun'};
  assert.deepEqual(callOptions(current,catalog),{...defaults,...current});
  assert(!acceptsCallOption('ttsZh','sora',catalog));
  assert(!acceptsCallOption('ttsJa','yun',catalog));
  assert.deepEqual(callOptions({ttsJa:'yun',ttsZh:'sora'},catalog),{...defaults,ttsZh:'iro'});
});

test('Breeze streams by default, honors false and rejects malformed switches',t=>{
  const root=sandbox(t);
  assert.equal(readVoicePaths(root).breezeStreaming,true);
  for(const [breezeStreaming,expected] of [[false,false],['true',false],['false',false],[1,false],[null,false],[true,true],[undefined,true]]){
    writeFileSync(join(root,'config.json'),JSON.stringify({breezeStreaming}));
    assert.equal(readVoicePaths(root).breezeStreaming,expected);
  }
});

test('Breeze tone labels are opt-in and independent of streaming',t=>{
  const root=sandbox(t);
  for(const breezeEmotion of [true,false,'true','false',1,null,undefined]){
    writeFileSync(join(root,'config.json'),JSON.stringify({breezeEmotion,breezeStreaming:false}));
    const prefs=readVoicePaths(root);
    assert.equal(!!prefs.breezeEmotion,breezeEmotion===true);
    assert.equal(prefs.breezeStreaming,false);
  }
});

test('Catalog entries require individual hashes and cannot select arbitrary local files',t=>{
  const root=sandbox(t),dir=join(root,'tts/references');
  mkdirSync(dir,{recursive:true});
  const marker=Buffer.from('RIFF----WAVE'+'fixture.'.repeat(10));
  const sha256=createHash('sha256').update(marker).digest('hex');
  for(const id of ['iro','alto','other'])writeFileSync(join(dir,id+'.wav'),marker);
  function read(extra){
    writeFileSync(join(root,'config.json'),JSON.stringify({referenceSha256:sha256,referenceVoices:extra}));
    return readVoicePaths(root);
  }
  const ok={id:'alto',name:'示例',sha256};
  const paths=read([ok]);
  assert.deepEqual(referenceCatalog(paths).map(v=>v.id),['iro','alto']);
  assert(!Object.hasOwn(referenceFor('alto',paths),'language'));
  for(const language of ['ja','zh']){
    const restricted=read([{...ok,language}]);
    assert.equal(referenceFor('alto',restricted).language,language);
    assert.equal(referenceCatalog(restricted)[1].language,language);
  }
  for(const language of [null,'','jA','en','zh/ja',false,['ja'],{}]){
    assert(read([{...ok,language}]).error);
  }
  assert.equal(referenceFor('other',paths),null);
  assert.equal(referenceFor('../alto',paths),null);
  writeFileSync(join(dir,'alto.wav'),Buffer.concat([marker,Buffer.from('changed')]));
  assert.equal(referenceFor('alto',paths),null);
  assert.deepEqual(referenceCatalog(paths).map(v=>v.id),['iro']);
  for(const value of [true,{},[ok,ok],[{...ok,name:''}],[{...ok,sha256:'bad'}],
    ...['..','CON','con','iro','nested/file','a.wav','abc\\def','http:','__proto__'].map(id=>[{...ok,id}])]){
    assert(read(value).error);
  }
});

const sdp='v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=fingerprint:sha-256 F1:02\r\na=ice-ufrag:Test\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n';
const control=randomBytes(24).toString('hex');
test('跟随配音按接听页最终语言预热并复用识别进程，手选模型不会跟着切换',async t=>{
  const qwen='qwen3-asr-0.6b-int8',sense='sensevoice';
  const keys=await webcrypto.subtle.generateKey({name:'ECDH',namedCurve:'P-256'},false,['deriveKey']);
  const pub=Buffer.from(await webcrypto.subtle.exportKey('raw',keys.publicKey)).toString('base64');
  for(const [selected,first,last,missing,expected] of [
    ['auto','zh','ja',null,[sense,qwen]],['auto','ja','zh',null,[qwen,sense]],
    ['auto','zh','zh',qwen,[sense]],['auto','ja','ja',sense,[qwen]],
    [qwen,'zh','ja',null,[qwen]],[sense,'ja','zh',null,[sense]]
  ]){
    const workers=[],saved={asrModel:selected,callSound:first};
    const calls=createCalls({localAsr:true,subscription:true,desktopPort:0,prewarm:true,available:()=>true,
      artwork:()=>null,avatar:()=>null,readContext:()=>({}),callTuning:()=>saved,
      canRecognize:model=>{assert.notEqual(model,'auto');return model!==missing;},
      recognizer:({model})=>{
        assert(workers.every(w=>w.closed));
        const worker={model,ready:Promise.resolve(),close(){this.closed=true;}};
        workers.push(worker);return worker;
      },speech:()=>({ready:Promise.resolve({}),close(){}})});
    t.after(()=>calls.stop());
    const {origin,hash}=new URL(await calls.invite({desktop:true}));
    saved.asrModel=last==='zh'?qwen:sense;
    const post=(route,params)=>fetch(origin+'/api/'+route,{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},
      body:JSON.stringify({token:hash.slice(1),...params,asrModel:saved.asrModel})});
    const check=await (await post('check')).json();
    assert(check.asrReady);assert.equal(check.preferred,first);
    assert.equal(check.hybrid,missing!==qwen);assert.equal(check.chinese,missing!==sense);
    assert(!Object.hasOwn(check,'asrModel'));
    if(missing){
      const language=missing===qwen?'ja':'zh';
      assert.equal((await post('warm',{language,revision:1})).status,503);
      assert.equal((await post('session',{mode:language,pub,control,localAsr:true})).status,503);
      assert.equal(workers.length,0);
    }
    for(const [revision,language] of [[1,first],[2,last],[2,last]]){
      assert((await (await post('warm',{language,revision})).json()).ready);
    }
    assert.equal((await post('warm',{language:first,revision:1})).status,409);
    assert.deepEqual(workers.map(w=>w.model),expected);
    assert.equal((await post('session',{mode:last,pub,control,localAsr:true})).status,201);
    assert.deepEqual(workers.map(w=>w.model),expected);
    assert(!workers.at(-1).closed);calls.stop();assert(workers.every(w=>w.closed));
  }
});
test('仅自动分配的临时端口会避开 Fetch 限制，每次重试都等关闭完成且最多尝试八次',async t=>{
  let count=0,active=false;
  t.mock.method(http,'createServer',()=>Object.assign(new EventEmitter(),{
    setTimeout(){},closeAllConnections(){},
    listen(){assert(!active);active=true;count++;queueMicrotask(()=>this.emit('listening'));},
    address(){return {port:count===2?18000:6666};},
    close(done){queueMicrotask(()=>{active=false;done?.();});}
  }));
  for(const port of [0,6666,0]){
    const calls=createCalls({desktopPort:port,available:()=>false,avatar:()=>null,artwork:()=>null});
    const start=count;
    try{
      const opened=calls.invite({desktop:true});
      if(!start)assert.equal(new URL(await opened).port,'18000');
      else if(port)assert.equal(new URL(await opened).port,'6666');
      else await assert.rejects(opened,/desktop/);
      assert.equal(count-start,!start?2:port?1:8);
    }finally{calls.stop();await Promise.resolve();}
  }
});
for(const desktop of [false,true])for(const mode of ['live','deep']){
  test((desktop?'Desktop':'Phone')+' / '+mode+' pins voice and timing to each invitation, including redial',async t=>{
    let time=1000,saved={...prefs},tunnelMs,usedTopics,receivedContext;
    const seed={stamp:3,connection:7,callSummary:'通话前的私密摘要',notes:[{text:'约好赏月'}]};
    const spawned=[],connections=[];
    const calls=createCalls({desktopPort:0,now:()=>time,callTuning:()=>saved,callDefaults:()=>({callMode:mode}),
      prewarm:true,available:()=>true,converterAvailable:()=>false,
      speech:({language,voiceId,accelerated})=>{
        spawned.push([language,voiceId,accelerated]);
        return {ready:Promise.resolve({accelerated:true}),close(){}};
      },
      expose:async({port,duration})=>{tunnelMs=duration;return {origin:'http://127.0.0.1:'+port,stop(){}};},
      verify:async()=>{},readContext:()=>seed,
      makeConversation:o=>{usedTopics=o.topics;receivedContext=o.topicContext;return {start(){}};},
      provider:async options=>{connections.push(options);return {sdp:'answer',close(){}};}
    });
    t.after(()=>calls.stop());
    const pair=await webcrypto.subtle.generateKey({name:'ECDH',namedCurve:'P-256'},false,['deriveKey']);
    const pub=Buffer.from(await webcrypto.subtle.exportKey('raw',pair.publicKey)).toString('base64');
    const next=async preferred=>{
      const {origin,hash}=new URL(await calls.invite({desktop,preferred}));
      return async (route,params={})=>{
        const result=await fetch(origin+'/api/'+route,{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},
          body:JSON.stringify({token:hash.slice(1),...params})});
        assert(result.ok,route+' status '+result.status);return result.json();
      };
    };
    const post=await next('ja');
    saved={...defaults,callMinutes:5,ttsZh:'iro'}; // Both languages pinned to one legacy voice.
    const data=await post('check',{callMinutes:60,topicCooldown:0,stopOnHide:true});
    assert(!Object.hasOwn(data,'stopOnHide'));
    assert.equal(data.duration,37*60000);
    assert.equal(data.remaining,13*60000);
    assert.deepEqual(data.topics,topicPolicy(prefs,data.duration));
    assert.equal(Object.hasOwn(data,'sightTiming'),false);
    assert.doesNotMatch(JSON.stringify(data),/alto|luna|sha256|ttsZh|ttsJa/);
    assert.equal(tunnelMs,desktop?undefined:data.duration);
    await post('warm',{language:'zh',revision:1,voiceId:'luna'});
    await post('warm',{language:'ja',revision:2});
    await post('warm',{language:'zh',revision:3});
    assert.deepEqual(spawned,[['ja','luna',true],['zh','alto',true],['ja','luna',true],['zh','alto',true]]);
    const answer=await post('session',{sdp,pub,control,mode:'zh',duration:100,callMinutes:60,ttsZh:'luna',topicIdeas:false});
    assert.equal(answer.remaining,data.duration);
    assert.equal(answer.realtime,mode==='live');
    assert.equal(connections[0].topicQuietMs,7000);
    assert.equal(Object.hasOwn(connections[0],'sightTiming'),false);
    for(const key of ['asrPauseMs','senseLanguage']){
      assert(!Object.hasOwn(data,key));
      assert(!Object.hasOwn(connections[0],key));
    }
    assert.equal(connections[0].topicIdeas,true);
    assert.deepEqual(usedTopics,mode==='live'?undefined:data.topics);
    assert.equal(connections[0].context,seed);
    assert.equal(receivedContext,mode==='live'?undefined:seed);
    assert.doesNotMatch(JSON.stringify([answer,data]),/通话前的私密摘要|约好赏月/);
    // Removing the selected voice must not switch an ongoing conversation.
    calls.refreshInvitation('alto');
    assert.deepEqual(spawned.at(-1),['zh','alto',true]);
    assert.equal(spawned.length,4);
    // Keep the heartbeat current and check both sides of the selected deadline.
    for(let n=0;n<74;n++){
      time+=30000;
      if(n===73)time--;
      const beat=await post('ping',{control});
      if(n===73)assert.equal(beat.remaining,1);
    }
    time++;
    const second=await next('zh');
    const fresh=await second('check',{stopOnHide:false,topicIdeas:true});
    assert.equal(fresh.topics.ideas,false);
    assert.equal(fresh.duration,300000);
    assert.equal(fresh.remaining,5*60000);
    assert(!Object.hasOwn(fresh,'stopOnHide'));
    assert.deepEqual(spawned.at(-1),['zh','iro',true]);
    // Removing only Japanese does not restart the active Chinese warm-up.
    const count=spawned.length;
    saved={...saved,ttsJa:''};
    calls.refreshInvitation('iro','zh');
    assert.equal(spawned.length,count);
    assert.equal((await second('check')).hybrid,false);
    // An unclaimed invitation, however, must stop prewarming a removed WAV.
    saved={...saved,ttsZh:'another',ttsJa:''};
    calls.refreshInvitation('iro');
    assert.deepEqual(spawned.at(-1),['zh','another',true]);
    const updated=await second('check');
    assert.equal(updated.hybrid,false);
    assert.equal(updated.chinese,true);
    assert.doesNotMatch(JSON.stringify(updated),/another|ttsZh|ttsJa/);
  });
}

test('translator selection is validated exactly and defaults to the live service independently of chat',()=>{
  const official={protocol:'openai',model:'gpt-6.3-astra'};
  assert.equal(defaults.captionModel,'auto');
  assert.equal(automaticTranslator(official),'gpt-6-luna');
  assert.equal(automaticTranslator({...official,model:'gpt-6-luna'}),'gpt-6-luna');
  for(const protocol of ['chat','responses']){
    assert.equal(automaticTranslator({...official,protocol}),null);
    assert.equal(captionMenu({...official,protocol})[0].translator.model,'gpt-6-luna');
  }
  const choices=captionMenu(official);
  assert.deepEqual(choices.map(x=>x.id),['gpt-6-luna','off','gpt-6.1-terra','gpt-6.3-astra']);
  for(const {id,name,hint} of choices){
    assert(name&&hint);assert(acceptsCallOption('captionModel',id));
    assert.equal(callOptions({captionModel:id}).captionModel,id);
  }
  for(const id of [null,{},[],123,'','__proto__','constructor','gpt-6-luna ','https://example.org','gpt-live-1.2']){
    assert(!acceptsCallOption('captionModel',id));
    assert.equal(callOptions({captionModel:id}).captionModel,'auto');
  }
});

test('the call translator picker preserves legacy choices and limits local ASR to bilingual or original captions',()=>{
  const base={callSource:'api',chatSource:'api',protocol:'openai',model:'gpt-6.3-astra',auxSource:'api'};
  const saved={captionModel:'gpt-6.1-terra'};
  migrateCaption(base,saved,captionMenu(base));
  assert.equal(saved.captionModel,'gpt-6.1-terra');
  const fixed={...base,auxModel:'gpt-6.3-astra'};
  migrateCaption(fixed,saved,captionMenu(fixed));
  assert.equal(saved.captionModel,'gpt-6.1-terra');
  const dormant={captionModel:'gpt-6.1-terra'};
  migrateCaption(fixed,dormant,captionMenu(fixed));
  assert.equal(dormant.captionModel,'gpt-6.3-astra');
  const local={...fixed,localAsr:true};
  assert.deepEqual(captionMenu(local).map(c=>c.id),['auto','off']);
  assert(!captionMenu(local).some(c=>c.translator));
  const prior={captionModel:'gpt-6-luna'};
  migrateCaption(local,prior,captionMenu(local));
  assert.deepEqual(prior,{captionModel:'gpt-6-luna'});
  const sub={...base,callSource:'subscription',auxModel:'gpt-6.1-terra'};
  const noApi=captionMenu(sub,{hasApi:false});
  assert.deepEqual(noApi.map(c=>c.translator?.source),['subscription',undefined]);
  const off={captionModel:'off'};
  migrateCaption(sub,off,noApi);
  assert.equal(off.captionModel,'off');
  for(const old of [{},{captionModel:'auto'}]){
    migrateCaption(sub,old,noApi);
    assert.equal(old.captionModel??'auto','auto');
  }
  const missing={captionModel:'gpt-6-luna'};
  migrateCaption(sub,missing,noApi);
  assert.equal(missing.captionModel,'gpt-6.1-terra');
  assert(!noApi.some(c=>c.id===missing.captionModel));
});

test('GPT-Live sends both new and legacy auto captions to Luna on the call service, even with mixed providers',async t=>{
  const root=sandbox(t),key=randomBytes(32),signal=new AbortController().signal;
  const catalog={defaultModel:'another',models:[
    {id:'another',label:'Another'},{id:'gpt-6-luna',label:'Luna',efforts:['medium','high']}
  ]};
  for(const source of ['api','subscription']){
    const sub=source==='subscription',id=sub?'subscription:gpt-6-luna':'gpt-6-luna';
    const profile={callSource:source,chatSource:'api',auxSource:'subscription',subscriptionCallModel:'another'};
    for(const [version,old] of [['new',null],['legacy',{captionModel:'auto'}],['saved',{independentCaptions:true,captionModel:'auto'}]]){
      const menu=captionMenu(profile,{catalog:version==='legacy'?null:catalog});
      assert.deepEqual(menu.filter(c=>c.isDefault).map(c=>c.id),[id]);
      assert.equal(menu.filter(c=>c.id===id).length,1);
      assert.equal(menu[0].name,sub?'订阅 · GPT-6 Luna':'API · GPT-6 Luna');
      assert(!menu.some(c=>c.id==='auto'));
      const vault=openVault(root,key,'test',source+version);
      if(old)vault.save({...initial(Date.now()),...old});
      let hooks,report;
      const sent=[];
      const bot=createDialogue({owner:source+version,captionModels:menu,send:()=>assert.fail('QQ'),
        openStorage:()=>vault,report:(_,state)=>{report=state;},
        voiceFactory:input=>{hooks=input;return {stop(){}};},
        ask:async(_h,_t,ctx)=>{sent.push(ctx.translator);return {out:'欢迎回来'};}});
      bot.ready();
      assert.equal(vault.load().independentCaptions,true);
      assert.equal(vault.load().captionModel,old?.captionModel);
      assert.equal(report.captionModel,id);
      assert.equal(hooks.callTuning().captionModel,id);
      assert.equal(bot.configure('captionModel','auto'),'invalid');
      await hooks.translate('おかえり。',{signal,captionModel:hooks.callTuning().captionModel});
      await hooks.translate('おかえり。',{signal});
      const expected={source,model:'gpt-6-luna',effort:sub?(version==='legacy'?'low':'medium'):'none'};
      assert.deepEqual(sent,[expected,expected]);
      bot.disconnect();
    }
  }
});

test('only a listed translator can receive a caption, and invitation snapshots survive changes to that picker',async t=>{
  const root=sandbox(t),key=randomBytes(32);
  let hooks;const sent=[];
  const api={callSource:'api',chatSource:'api',auxSource:'api',auxModel:'gpt-6.3-astra'};
  const mixed=captionMenu({...api,auxSource:'subscription',subscriptionCallModel:'assist'},
    {catalog:{models:[{id:'translate',label:'Translate'}]}});
  const start=captionModels=>{
    const bot=createDialogue({owner:'owner',captionModels,send:()=>assert.fail('QQ'),
      openStorage:id=>openVault(root,key,'test',id),report(){},
      voiceFactory:input=>{hooks=input;return {stop(){}};},
      ask:async(_h,_t,ctx)=>{sent.push(ctx.translator);return {out:'你好'};}});
    bot.ready();return bot;
  };
  let bot=start(mixed);
  const offSignal=new AbortController().signal;
  assert.equal(bot.configure('captionModel','off'),'ok');
  assert.equal(hooks.callTuning().captionModel,'off');
  assert.equal(await hooks.translate('こんにちは',{signal:offSignal}),null);
  bot.disconnect();
  bot=start(mixed);
  assert.equal(hooks.callTuning().captionModel,'off');
  assert.equal(await hooks.translate('你好',{signal:offSignal,needJapanese:true}),null);
  assert.equal(sent.length,0);
  assert.equal(bot.configure('captionModel','subscription:unknown'),'invalid');
  assert.equal(bot.configure('captionModel','deepseek:deepseek-flash'),'invalid');
  assert.equal(bot.configure('captionModel','subscription:translate'),'ok');
  assert.equal(await hooks.translate('こんにちは',{signal:offSignal,captionModel:'off'}),null);
  assert.equal(sent.length,0);
  const invitation=hooks.callTuning().captionModel;
  assert.equal(bot.configure('captionModel','gpt-6.1-terra'),'ok');
  const signal=new AbortController().signal;
  await hooks.translate('こんにちは',{signal,captionModel:invitation});
  await hooks.translate('こんにちは',{signal});
  assert.deepEqual(sent.map(x=>[x.source,x.model]),[['subscription','translate'],['api','gpt-6.1-terra']]);
  assert.equal(bot.configure('captionModel',invitation),'ok');
  bot.disconnect();
  bot=start(captionMenu(api));
  assert.equal(hooks.callTuning().captionModel,invitation);
  assert.equal(await hooks.translate('こんにちは',{signal}),null);
  assert.equal(sent.length,2);
  bot.disconnect();
  bot=start(mixed);
  assert.equal(hooks.callTuning().captionModel,invitation);
  await hooks.translate('こんにちは',{signal});
  assert.equal(sent.at(-1).model,'translate');
  bot.disconnect();
});

for(const desktop of [false,true])test((desktop?'PC':'Phone')+' Irodori uses the translator from invitation creation, never the browser',async t=>{
  let saved,received,time=1000;
  const jobs=[],spoken=[];
  const calls=createCalls({desktopPort:0,now:()=>time,callTuning:()=>({...defaults,captionModel:saved}),prewarm:true,
    available:()=>true,converterAvailable:()=>false,avatar:()=>null,artwork:()=>null,
    speech:()=>({ready:Promise.resolve({accelerated:true}),async speak(line){spoken.push(line);return {sound:'YWJj',duration:400,fmt:'mp3'};},close(){}}),
    expose:async({port})=>({origin:'http://127.0.0.1:'+port,stop(){}}),verify:async()=>{},readContext:()=>({}),
    translate:async(text,opts)=>{jobs.push({text,...opts});return {out:'你先睡着了。'};},
    provider:async options=>{received=options;return {sdp:'answer',close(){}};}
  });
  t.after(()=>calls.stop());
  const pair=await webcrypto.subtle.generateKey({name:'ECDH',namedCurve:'P-256'},false,['deriveKey']);
  const pub=Buffer.from(await webcrypto.subtle.exportKey('raw',pair.publicKey)).toString('base64');
  for(const expected of ['gpt-6.1-terra','off','auto']){
    saved=expected;
    const {origin,hash}=new URL(await calls.invite({desktop,preferred:'ja'}));
    const post=async(route,data={})=>{
      const resp=await fetch(origin+'/api/'+route,{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},
        body:JSON.stringify({token:hash.slice(1),captionModel:'gpt-6.3-astra',...data})});
      const result=await resp.json();assert(resp.ok,route+' '+resp.status);
      assert.doesNotMatch(JSON.stringify(result),/captionModel|gpt-6/);
    };
    saved=expected==='off'?'auto':'off';
    await post('check');await post('session',{sdp,pub,control,mode:'ja',remember:false});
    const c=received.hybrid;
    c.start();
    c.listen({event_id:'q',start_ms:0,end_ms:200,delta:'我先睡着了吗？'});
    const delta=expected==='off'?'東京大学。':'先に寝たね。';
    c.output({event_id:'a',start_ms:250,end_ms:450,delta});
    await new Promise(ok=>setImmediate(ok));
    assert.equal(spoken.at(-1),delta);
    if(expected==='off')assert.equal(jobs.length,1);
    else{
      assert.equal(jobs.at(-1).captionModel,expected);
      assert.equal(jobs.at(-1).captionContext.current.user,'我先睡着了吗？');
    }
    assert.deepEqual(c.resume(),[]);
    calls.stop();
    time+=6000;
  }
  assert.equal(jobs.length,2);
});

for(const [desktop,language] of [[true,'ja'],[false,'zh']]){
  test((desktop?'Desktop':'Phone')+' keeps QQ speech through native mode and reuses it for '+language+' on the first poll',async t=>{
    const clips=[],uploads=[],events=[];
    let time=1000,hybrid;
    const speaker=createVoiceReplies({available:()=>true,upload:async(_,clip)=>{uploads.push(clip);return async()=>true;},
      speech:options=>{
        events.push(['open',options.language,options.voiceId]);
        return {ready:Promise.resolve({fmt:'wav',sound:'greeting',accelerated:true}),
          async speak(text){clips.push(text);return {fmt:'mp3',duration:900,sound:text};},
          close(){events.push(['close']);this.closed=true;}};
      }});
    const calls=createCalls({desktopPort:0,now:()=>time,inviteLifetime:60000,prewarm:true,residentSpeech:speaker,
      artwork:()=>null,avatar:()=>null,callTuning:()=>({callSound:'native',ttsJa:'iro',ttsZh:'iro'}),
      available:()=>true,converterAvailable:()=>false,speech:()=>{events.push(['extra']);throw Error('second model');},
      expose:async({port})=>({origin:'http://127.0.0.1:'+port,stop(){}}),verify:async()=>{},readContext:()=>({}),
      translate:async()=>({out:'我在听呢。'}),provider:async conf=>{hybrid=conf.hybrid;return {sdp:'answer',close(){}};}});
    t.after(()=>{calls.stop();speaker.close();});
    speaker.select('iro',language);
    const only=[['open',language,'iro']];
    const invite=async preferred=>{
      const {origin,hash}=new URL(await calls.invite({desktop,preferred}));
      assert.equal(speaker.phase,'paused');assert.deepEqual(events,only);
      return async(route,body={})=>{
        const resp=await fetch(origin+'/api/'+route,{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},
          body:JSON.stringify({token:hash.slice(1),...body})});
        const data=await resp.json();assert(resp.ok,route+' '+resp.status);return data;
      };
    };
    let post=await invite();
    assert.equal((await post('warm',{language:'native',revision:1})).ready,true);
    calls.stop();await new Promise(ok=>setImmediate(ok));
    assert.equal(speaker.phase,'ready');assert.deepEqual(events,only);
    time+=6000;
    post=await invite();
    for(const [revision,mode] of [[1,language],[2,'native'],[3,language]]){
      const result=await post('warm',{language:mode,revision});
      assert.equal(result.ready,true);assert.deepEqual(events,only);
      if(mode!=='native')assert.equal(result.accelerated,true);
    }
    const pair=await webcrypto.subtle.generateKey({name:'ECDH',namedCurve:'P-256'},false,['deriveKey']);
    const pub=Buffer.from(await webcrypto.subtle.exportKey('raw',pair.publicKey)).toString('base64');
    await post('session',{sdp,control,pub,mode:language,remember:false});
    await post('ping',{control});
    const line=language==='ja'?'ちゃんと聞いてるよ。':'我在听你说话呢。';
    hybrid.output({event_id:'speech',start_ms:100,end_ms:700,delta:line});
    await new Promise(ok=>setImmediate(ok));
    assert.deepEqual(clips,[line]);assert.deepEqual(uploads,[]);
    calls.stop();await new Promise(ok=>setImmediate(ok));
    assert.equal(speaker.phase,'ready');
    const qq=await speaker.prepare({},'iro',{text:'next',tone:'quiet'},new AbortController().signal,language);
    assert.equal(typeof qq.send,'function');assert.deepEqual(uploads.map(c=>c.sound),['next']);
    time+=6000;
    await invite(language);
    time+=61000;
    // A replacement invitation makes the previous ticket expire synchronously.
    await invite(language);
    calls.stop();await new Promise(ok=>setImmediate(ok));
    assert.equal(speaker.phase,'ready');assert.deepEqual(events,only);
    speaker.close();assert.deepEqual(events,[...only,['close']]);
  });
}

test('call center saves only supported sound modes, prewarms the matching engine and honors a one-off QQ request',async t=>{
  for(const value of ['ja','zh','native','vc'])assert.equal(acceptsCallOption('callSound',value),true);
  for(const value of [null,1,{},false,'auto','vc-ja','live-ja','deep',''])assert.equal(callOptions({callSound:value}).callSound,'ja');
  for(const [sound,override,expect] of [['ja',null,'ja'],['zh',null,'zh'],['vc',null,'vc'],['native',null,'native'],['vc','hybrid-zh','zh']]){
    const requested=[],closed=[];
    const worker=id=>{
      requested.push(id);
      return {ready:Promise.resolve({}),close(){closed.push(id);}};
    };
    let next=sound;
    const calls=createCalls({key:'unused',desktopPort:0,prewarm:true,
      callTuning:()=>({...prefs,callSound:next}),avatar:()=>null,artwork:()=>null,
      available:lang=>lang!=='native',converterAvailable:()=>true,
      converter:()=>worker('vc'),speech:({language})=>worker(language),
      expose:async({port})=>({origin:'http://127.0.0.1:'+port,stop(){}}),verify:async()=>{},
      readContext:()=>assert.fail('do not query memory before pickup'),provider:()=>assert.fail('no paid session')});
    t.after(()=>calls.stop());
    const {origin,hash}=new URL(await calls.invite(override?{preferred:override}:{desktop:true}));
    next='native';
    const result=await fetch(origin+'/api/check',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},
      body:JSON.stringify({token:hash.slice(1),preferred:'ja'})});
    assert.equal(result.status,200);
    assert.equal((await result.json()).preferred,expect);
    assert.deepEqual(requested,expect==='native'?[]:[expect]);
    calls.stop();
    assert.deepEqual(closed,requested);
  }
});
