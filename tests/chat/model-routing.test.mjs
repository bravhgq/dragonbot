import assert from 'node:assert/strict';
import test from 'node:test';
import {contextPolicy,deepseekEndpoint,deepseekWindow,flash,installCompanion,officialEndpoint,parseCompanion} from '../../src/companion.mjs';
import {configureProvider,createProvider,forCall,listModels,measureVoiceRequests,request} from '../../src/chat/provider.mjs';
import {answer,liveCaption} from '../../src/chat/model.mjs';
import {captionMenu} from '../../src/calls/call-options.mjs';
import {describeFrame} from '../../src/subscription/text.mjs';
import {CodexSession} from '../../src/subscription/codex.mjs';

const pro='deepseek-v4-pro',custom='https://fixture.invalid/api/v1';
const sourceNames=['api','subscription','deepseek','custom'];
const host={api:officialEndpoint,deepseek:deepseekEndpoint,custom};
const credentials={api:'official-fixture',deepseek:'deep-fixture',custom:'custom-fixture'};
const model=(source,role)=>source==='deepseek'?(role==='voice'?flash:pro):source+'-'+role;
function fixture(chatSource,callSource,auxSource){
  return parseCompanion({chatSource,callSource,auxSource,localAsr:true,
    protocol:chatSource==='custom'?'responses':chatSource==='deepseek'?'deepseek':'openai',
    model:model(chatSource,'chat'),voiceModel:model(callSource,'voice'),auxModel:model(auxSource,'aux'),
    subscriptionChatModel:'subscription-chat',subscriptionCallModel:'subscription-aux',
    endpoint:custom,customProtocol:'responses',customEndpoint:custom,
    subscriptionChatEffort:'high',subscriptionCallEffort:'low',voiceEffort:'none',apiChatEffort:'high',apiCallEffort:'low'});
}
function body(job){
  return {input:[{role:'developer',content:[{type:'input_text',text:'测试',prompt_cache_breakpoint:{mode:'explicit'}}]},
    {role:'user',content:'虚构例句'}],prompt_cache_options:{mode:'explicit'},max_output_tokens:320,
    text:{format:{name:job,strict:true,type:'json_schema',schema:{type:'object',properties:{out:{type:'string'}},
      required:['out'],additionalProperties:false}}}};
}
const reply=text=>Response.json({status:'completed',output:[{type:'reasoning',summary:[]},
  {type:'message',content:[{type:'output_text',text:JSON.stringify(text)}]}]});
const read=r=>JSON.parse(r.output.find(m=>m.type==='message').content[0].text);

function offlineProvider(t){
  t.mock.method(CodexSession.prototype,'start',async function(){this.threadId='offline';});
  t.mock.method(CodexSession.prototype,'thread',async function({model,effort}){this.got={source:'subscription',model,effort};});
  t.mock.method(CodexSession.prototype,'rpc',async function(method,params){
    assert.equal(method,'turn/start');
    assert.doesNotMatch(JSON.stringify(params),/fixture/);
    this.emit('notice','turn/completed',{turn:{status:'completed',items:[{type:'agentMessage',text:JSON.stringify(this.got)}]}});
    return {};
  });
  const fetcher=async(url,options)=>{
    const packet=JSON.parse(options.body);
    const source=Object.keys(host).find(s=>host[s]+'/responses'===url);
    assert(source);
    assert.equal(options.headers.Authorization,'Bearer '+credentials[source]);
    assert.equal(options.redirect,'error');
    assert.doesNotMatch(options.body,/fixture/);
    return reply({source,model:packet.model,effort:packet.reasoning?.effort});
  };
  return profile=>createProvider(profile,credentials.custom,fetcher,undefined,credentials.deepseek);
}

test('all 64 text combinations isolate credentials, speech, auxiliary tasks and simultaneous chat',async t=>{
  const provider=offlineProvider(t);
  for(const chat of sourceNames)for(const voice of sourceNames)for(const aux of sourceNames){
    const send=provider(fixture(chat,voice,aux));
    const run=async(job,source,role,effort)=>{
      await Promise.resolve();
      const result=read(await send(credentials.api,body(job)));
      assert.equal(result.source,source);
      assert.equal(result.model,model(source,role));
      assert.equal(result.effort,source==='custom'?undefined:effort);
    };
    await Promise.all([
      forCall(()=>run('astra_phone_reply',voice,'voice','none'))(),
      forCall(()=>run('chat_reply',aux,'aux','low'))(),
      forCall(()=>run('astra_call_review',aux,'aux','low'))(),
      run('describe_frame',aux,'aux','low'),run('live_caption',aux,'aux','low'),run('chat_reply',chat,'chat','high')
    ]);
  }
});

test('voice timing counts only full reply requests across all local recognition routes',async t=>{
  const provider=offlineProvider(t);
  for(const source of sourceNames){
    const send=provider(fixture('api',source,'api'));
    const stats={};
    const result=await measureVoiceRequests(stats,forCall(async()=>{
      await Promise.all(['describe_frame','avatar_reaction','live_caption','chat_reply'].map(job=>send(credentials.api,body(job))));
      assert.deepEqual(stats,{});
      return send(credentials.api,body('astra_phone_reply'));
    }));
    assert.equal(read(result).source,source);
    assert.deepEqual(Object.keys(stats),['modelMs']);
    assert(Number.isFinite(stats.modelMs)&&stats.modelMs>=0);
  }
});

test('voice timing isolates concurrent calls, includes retries and excludes counts and gaps',async t=>{
  let now=0;
  t.mock.method(performance,'now',()=>now);
  const pending=Promise.withResolvers();
  const send=createProvider(fixture('api','api','api'),'',async(url,{body:payload})=>{
    if(url.endsWith('/input_tokens')){now+=41;return Response.json({input_tokens:8});}
    const line=JSON.parse(payload).input.at(-1).content;
    if(line==='等待')await pending.promise;
    if(line==='重试'){now+=7;throw Error('offline');}
    return {ok:true,json:async()=>{now+=12;return line;}};
  });
  const ask=(line,options)=>send(credentials.api,{...body('astra_phone_reply'),input:[{role:'user',content:line}]},options);
  const first={},second={};
  const waiting=measureVoiceRequests(first,()=>ask('等待'));
  await measureVoiceRequests(second,async()=>{
    await ask('预估',{count:true});
    assert.deepEqual(second,{});
    await assert.rejects(ask('重试'),/offline/);
    now+=23;
    assert.equal(await ask('好啦'),'好啦');
  });
  pending.resolve();
  assert.equal(await waiting,'等待');
  await ask('关闭后');
  assert.deepEqual(first,{modelMs:95});
  assert.deepEqual(second,{modelMs:19});
});

test('concurrent translators override the call scope only for captions on an all-subscription profile',async t=>{
  const profile=parseCompanion({chatSource:'subscription',callSource:'subscription',auxSource:'subscription'});
  const send=offlineProvider(t)({...profile,customProtocol:'responses',customEndpoint:custom});
  const routes=[['api','gpt-6.3-astra','medium'],['deepseek',pro,'high'],
    ['custom','custom-caption',''],['subscription','caption-choice','high']];
  await Promise.all(routes.map(async([source,model,effort])=>{
    const options={translator:{source,model,effort}};
    const caption=()=>send(credentials.api,{...body('live_caption'),model:'gpt-6-luna',reasoning:{effort:'none'}},options);
    const [direct,scoped,review]=await Promise.all([caption(),forCall(caption)(),
      forCall(()=>send(credentials.api,body('astra_call_review'),options))()]);
    assert.deepEqual(read(direct),{source,model,...(effort?{effort}:{})});
    assert.deepEqual(read(scoped),read(direct));
    assert.deepEqual(read(review),{source:'subscription',model:'',effort:'low'});
    if(source==='api')await assert.rejects(send('',body('live_caption'),options),/credential/);
  }));
});

test('only subtitles use the Codex default alongside compatible chat and DeepSeek call assistance',async t=>{
  const send=offlineProvider(t)(parseCompanion({protocol:'responses',endpoint:custom,model:'custom-chat',
    auxSource:'deepseek',auxModel:pro,apiCallEffort:'high'}));
  const options={translator:{source:'subscription',model:'',effort:'low'}};
  const [caption,frame,chat]=await Promise.all([
    forCall(()=>send('',{...body('live_caption'),model:'gpt-6-luna'},options))(),
    forCall(()=>send('',body('describe_frame'),options))(),send('',body('chat_reply'),options)
  ]);
  assert.deepEqual(read(caption),{source:'subscription',model:'',effort:'low'});
  assert.deepEqual(read(frame),{source:'deepseek',model:pro,effort:'high'});
  assert.deepEqual(read(chat),{source:'custom',model:'custom-chat'});
});

test('local recognition ignores a dormant caption service without requiring its credentials or endpoint',async t=>{
  const profile=parseCompanion({localAsr:true,voiceModel:'api-voice',auxSource:'api',auxModel:'api-aux'});
  const options={translator:{source:'custom',model:'old-translator',effort:''}};
  const send=offlineProvider(t)(profile);
  assert.equal(read(await forCall(()=>send(credentials.api,body('live_caption'),options))()).model,'api-aux');
});

test('DeepSeek uses its own Responses endpoint, system instructions, compatible options and local token counts',async()=>{
  const p=parseCompanion({protocol:'deepseek',model:pro,auxModel:pro,endpoint:'https://wrong.invalid'});
  assert.equal(contextPolicy(p).window,deepseekWindow);
  assert.equal(p.endpoint,deepseekEndpoint);
  assert(p.localAsr);
  const packets=[];
  const send=createProvider(p,credentials.custom,async(url,opts)=>{
    assert.equal(url,'https://api.deepseek.com/responses');
    assert.equal(opts.headers.Authorization,'Bearer '+credentials.deepseek);
    assert.doesNotMatch(opts.body,/prompt_cache|developer|fixture|"store"/);
    packets.push(JSON.parse(opts.body));
    return reply({out:'完成'});
  },undefined,credentials.deepseek);
  const plain=body('chat_reply');
  assert.ok((await send(credentials.api,plain,{count:true})).input_tokens>0);
  await assert.rejects(send('',{...plain,tools:[{type:'web_search'}]}));
  assert.equal(packets.length,0);
  await send(credentials.api,plain);
  assert.equal(plain.input[0].role,'developer');
  assert.equal(packets[0].input[0].role,'system');
  assert.equal(packets[0].model,pro);
  assert.equal(packets[0].reasoning.effort,'none');
  assert.equal(packets[0].text.format.name,'chat_reply');
  const photo=body('picture_reply');
  photo.input[1].content=[{type:'input_image',image_url:'data:image/jpeg;base64,/9j/2Q=='}];
  await send(credentials.api,photo);
  assert.equal(packets[1].model,flash);
  const available=await listModels({protocol:'deepseek',endpoint:custom},credentials.deepseek,async(url,options)=>{
    assert.equal(url,'https://api.deepseek.com/models');
    assert.equal(options.headers.Authorization,'Bearer '+credentials.deepseek);
    assert.equal(options.redirect,'error');
    return Response.json({data:[{id:pro},{id:flash},{id:'unknown'}]});
  });
  assert.deepEqual(available,[flash,pro]);
  for(const key of ['', 'sk-proj-test']){
    const denied=createProvider(p,'wrong',()=>assert.fail('credential leaked'),null,key);
    await assert.rejects(denied(credentials.api,plain),/credential/);
    await assert.rejects(listModels({protocol:'deepseek'},key,()=>assert.fail('credential leaked')),/credential/);
  }
  for(const invalid of [{model:'other'},{window:deepseekWindow+1},{voiceEffort:'medium'},{apiChatEffort:'xhigh'},
    {localAsr:false},{auxSource:'other'},{auxModel:'unknown'},{chatSource:'api'},{callSource:'custom',voiceModel:'other'}])
    assert.throws(()=>parseCompanion({protocol:'deepseek',...invalid}));
});

test('the custom schema downgrade stays on that service and a rejected DeepSeek key never falls back',async()=>{
  const seen=[];
  const send=createProvider(fixture('custom','deepseek','api'),credentials.custom,async(url,options)=>{
    seen.push(url);
    const request=JSON.parse(options.body);
    if(seen.length===1)return Response.json({error:{code:'json_schema'}},{status:400});
    if(seen.length===2)assert(!request.text);
    else assert(request.text.format.schema);
    if(url.startsWith(deepseekEndpoint))return Response.json({error:{code:'invalid'}},{status:401});
    return reply({out:'好'});
  },null,credentials.deepseek);
  await send(credentials.api,body('chat_reply'));
  await assert.rejects(forCall(()=>send(credentials.api,body('astra_phone_reply')))(),{http:401});
  await forCall(()=>send(credentials.api,body('astra_call_review')))();
  assert.deepEqual(seen,[custom,custom,deepseekEndpoint,officialEndpoint].map(s=>s+'/responses'));
});

test('actual chat, frame, caption and speech builders honor each row, even with a previously pinned OpenAI caption',async t=>{
  const p=installCompanion({...fixture('api','custom','deepseek'),id:'f'.repeat(32),personality:'虚构伙伴',name:'小满'});
  configureProvider(credentials.custom,undefined,credentials.deepseek);
  assert.deepEqual(captionMenu(p).map(x=>x.id),['auto','off']);
  const jobs=[],calls=[];
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    const payload=JSON.parse(options.body);
    const job=payload.text.format.name;
    const route=job==='chat_reply'?'api':job==='astra_phone_reply'?'custom':'deepseek';
    jobs.push(job);
    assert.equal(url,host[route]+'/responses');
    assert.equal(options.headers.Authorization,'Bearer '+credentials[route]);
    if(job==='describe_frame'){
      assert.equal(payload.model,flash);
      assert.match(options.body,/input_image/);
      return reply({scene:'右侧有一张橙色卡片。'});
    }
    if(job==='live_caption')assert.equal(payload.model,pro);
    if(job==='astra_phone_reply'){
      calls.push(payload.input);
      assert.doesNotMatch(options.body,/input_image|prompt_cache|subscriptionPhone/);
    }
    return reply({out:'橙色。',ja:'オレンジ色だよ。',tone:'warm',searchQuery:''});
  });
  const frame=forCall(()=>describeFrame('/9j/2Q==',true,undefined,{currentUser:'有什么颜色？'},
    (payload,options)=>request(credentials.api,payload,options)));
  const [scene,chat,caption]=await Promise.all([frame(),answer(credentials.api,[],'你好'),liveCaption(credentials.api,'オレンジ色。',{captionModel:'gpt-6-luna'})]);
  const phone=await forCall(()=>answer(credentials.api,[],'什么颜色？',{hybrid:true,language:'ja',screen:true,subscriptionView:scene}))();
  assert.equal(phone.ja,'オレンジ色だよ。');assert.equal(chat.out,caption.out);
  assert.match(JSON.stringify(calls[0][0]),/中文、日语或中日混合/);
  assert.doesNotMatch(JSON.stringify(calls[0][0]),/用户讲中文/);
  assert.deepEqual(jobs.sort(),['astra_phone_reply','chat_reply','describe_frame','live_caption']);
  assert.match(calls[0][1].content,/右侧有一张橙色卡片/);
  const lines=Array.from({length:40},(_,i)=>({role:i%2?'assistant':'user',content:'第'+i+'句'}));
  await forCall(answer)(credentials.api,lines,'刚才呢？',{hybrid:true,language:'ja',time:'12:34',web:{plan:true}});
  assert.deepEqual(calls[1][0],calls[0][0]);
  assert.doesNotMatch(JSON.stringify(calls[1]),/橙色卡片/);
  const bg=calls[1][1].content;
  assert.deepEqual(JSON.parse(bg.slice(bg.indexOf('{'))).本次通话.map(row=>row[1]),lines.map(m=>m.content));
  assert(bg.indexOf('第39句')<bg.indexOf('12:34'));
});
