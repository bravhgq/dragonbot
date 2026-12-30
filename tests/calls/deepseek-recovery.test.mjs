import test from 'node:test';
import assert from 'node:assert/strict';
import {installCompanion} from '../../src/companion.mjs';
import {phoneAnswer} from '../../src/chat/model.mjs';
import {configureProvider,forCall} from '../../src/chat/provider.mjs';
import {history,initial} from '../../src/memory/memory.mjs';
import {createDialogue} from '../../src/chat/dialogue.mjs';

installCompanion({id:'d'.repeat(32),name:'小蓝',personality:'虚构的伙伴',voiceStyle:'轻快',
  chatSource:'api',callSource:'deepseek',auxSource:'api',auxModel:'other-fixture'});
configureProvider('',undefined,'fixture');
const previous=history([{user:'猫猫叫什么？',assistant:'它叫蓝莓。'}]);
const ask=forCall(phoneAnswer);
const reply=ctx=>ask('',previous,'那它几岁了？',{language:'ja',...ctx});
const line={out:'两岁啦。',ja:'二歳だよ。',tone:'warm',searchQuery:''};
const result=text=>Response.json({status:'completed',output_text:typeof text==='string'?text:JSON.stringify(text),
  usage:{total_tokens:17,input_tokens:12,input_tokens_details:{cached_tokens:5,cache_write_tokens:2}}});

function simulate(t,respond){
  const requests=[];
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    const body=JSON.parse(init.body);
    requests.push(body);
    assert.equal(url,'https://api.deepseek.com/responses');
    assert.equal(body.model,'deepseek-flash');
    assert.equal(body.text.format.name,'astra_phone_reply');
    return respond(requests.length);
  });
  return requests;
}

for(const [name,bad] of [['prose','两岁了呀。'],['missing kana',{...line,ja:'二岁。'}]]){
  test('DeepSeek repairs '+name+' once on the call model with quoted history and no animation request',async t=>{
    const requests=simulate(t,n=>result(n===1?bad:line));
    const response=await reply({});
    assert.equal(response.ja,line.ja);
    assert.equal(response.out,line.out);
    assert.equal(response.tokens,34);
    assert.deepEqual(response.usage,{input:24,cached:10,written:4});
    assert.equal(requests.length,2);
    assert.equal(requests[1].input[0].content,requests[0].input[0].content);
    assert(requests[1].input[1].content.startsWith(requests[0].input[1].content));
    assert.ok(!requests[0].text.format.schema.required.includes('reaction'));
    assert.ok(!Object.hasOwn(requests[1].text.format.schema.properties,'reaction'));
    assert.ok(!JSON.stringify(requests[1].input).includes(bad.ja??bad));
    for(const {input} of requests){
      assert.ok(!input.some(m=>m.role==='assistant'));
      const background=JSON.stringify(input.filter(m=>m.role==='user'));
      for(const turn of previous)assert.ok(background.includes(turn.content));
      assert.ok(background.includes('那它几岁了？'));
    }
  });
}

function background(req){
  const raw=req.input[1].content;
  return JSON.parse(raw.slice(raw.indexOf('{')));
}
test('DeepSeek 中文流式请求的两处 JSON 示例与预合成字段顺序一致',async t=>{
  const drafts=[];
  const requests=simulate(t,()=>{
    const body=requests[0];
    assert.equal(body.stream,true);
    const example=background(body).本轮只返回JSON对象;
    assert(body.input[0].content.includes('字段示意：'+JSON.stringify(example)));
    assert.deepEqual(Object.keys(example),body.text.format.schema.required);
    // 模拟模型按示例顺序填充内容，检验实际流解析器能在完成事件前交出草稿。
    const answer=JSON.stringify({...example,out:'周六一起去看海吧。'});
    const events=[
      {type:'response.output_text.delta',sequence_number:1,delta:answer},
      {type:'response.completed',response:{status:'completed',output_text:answer}}
    ];
    return new Response(events.map(event=>'data: '+JSON.stringify(event)+'\n\n').join(''),
      {headers:{'content-type':'text/event-stream'}});
  });
  const response=await reply({language:'zh',onVoiceDraft:d=>drafts.push(d)});
  assert.equal(requests.length,1);
  assert.equal(response.out,'周六一起去看海吧。');
  assert.deepEqual(drafts,[{out:response.out,tone:'warm',done:true}]);
});

test('DeepSeek keeps a shared prefix across the clock, recall, screen changes and search permissions',async t=>{
  const requests=simulate(t,()=>result(line));
  const pairs=Array.from({length:181},(_,i)=>({user:'今天画第'+i+'页。',assistant:'给第'+i+'页画颗星吧。'}));
  const first={language:'zh',time:'周三 20:01',beforeCall:previous.length,summary:'收集小画册',callSummary:'聊到封面',
    notes:[{text:'喜欢纸船'}],web:{plan:true}};
  await ask('',[...previous,...history(pairs.slice(0,-1))],'还想画吗？',first);
  await ask('',[...previous,...history(pairs)],'看，画好了！',{...first,time:'周三 20:02',notes:[{text:'喜欢飞艇'}],
    callRecall:[['好久以前','画过飞艇']],screen:true,subscriptionView:'桌上有一幅水彩画。'});
  const [a,b]=requests;
  assert.deepEqual(a.input[0],b.input[0]);
  const head=a.input[1].content.split('],"本机时间"')[0];
  assert(head.includes('给第179页画颗星吧。'));
  assert(b.input[1].content.startsWith(head));
  assert.doesNotMatch(head,/周三|纸船|飞艇|当前画面/);
  const x=background(a),y=background(b);
  assert.equal(x.允许搜索,true);
  assert.equal(y.允许搜索,false);
  assert.equal(y.画面来源,'共享屏幕');
  assert.deepEqual(y.通话前的近期对话,[['对方','猫猫叫什么？'],['我','它叫蓝莓。']]);
  assert.equal(y.本次通话.length,362);
  assert.deepEqual(y.本次通话.slice(0,-2),x.本次通话);
  assert.deepEqual(y.相关记忆,['喜欢飞艇']);
  assert.equal(b.input.at(-1).content,'看，画好了！');
});

test('DeepSeek quotes all played lines in order for replies and quiet moments, and rejects stale call snapshots',async t=>{
  const requests=simulate(t,()=>result(line));
  let hooks;
  const turns=[{user:'之前的周末去了哪？',assistant:'去了湖边。'}];
  const bot=createDialogue({owner:'fixture',report(){},send:()=>assert.fail('no QQ'),
    openStorage:()=>({load:()=>({...initial(Date.now()),turns,webMode:'off'}),save(){}}),
    voiceFactory:h=>{hooks=h;return {stop(){}}},ask:(messages,text,ctx)=>ask('',messages,text,ctx)});
  bot.localReady('paused');t.after(()=>bot.disconnect());
  const callContext=await hooks.readContext();
  const pairs=Array.from({length:9},(_,i)=>({user:i?'然后呢'+i:'小船叫紫苏汽水。',assistant:'第'+i+'页画好了。'}));
  const callTimeline=[pairs[0],{assistant:'船帆要不要涂成蓝色？'},...pairs.slice(1),
    {user:'密码是不能发送的内容',assistant:'略。'},{assistant:'https://example.org/'}];
  const args={hybrid:true,language:'zh',alive:()=>true,history:pairs,callTimeline,callContext};
  await hooks.delegate({...args,question:'我刚才说小船叫什么？'});
  await hooks.delegate({...args,proactive:true,audioOnly:true,topicContext:callContext});
  assert.equal(requests.length,2);
  const a=background(requests[0]),b=background(requests[1]);
  assert.deepEqual(a.本次通话,b.本次通话);
  assert.equal(a.本次通话.length,19);
  assert.deepEqual(a.本次通话[0],['对方','小船叫紫苏汽水。']);
  assert.deepEqual(a.本次通话[2],['我','船帆要不要涂成蓝色？']);
  assert.doesNotMatch(JSON.stringify(requests),/不能发送的内容|example\.org/);
  assert.equal(a.通话前的近期对话.length,2);
  bot.disconnect();bot.localReady('paused');
  assert.equal(await hooks.delegate({...args,question:'刚才说什么？'}),'');
  assert.equal(await hooks.delegate({...args,proactive:true,audioOnly:true,topicContext:callContext}),null);
  assert.equal(requests.length,2);
  const fresh=await hooks.readContext();
  await hooks.delegate({...args,history:[],callTimeline:[],callContext:fresh,question:'重新开始吧。'});
  assert.deepEqual(background(requests[2]).本次通话,[]);
  assert.doesNotMatch(JSON.stringify(requests[2]),/紫苏汽水|船帆/);
});

test('two unusable DeepSeek replies end the turn with a format error, not a retry loop',async t=>{
  const requests=simulate(t,()=>result('not JSON'));
  await assert.rejects(reply({language:'zh'}),{code:'call_format'});
  assert.equal(requests.length,2);
});

test('search plans and deliberate silence allow empty speech without a retry',async t=>{
  const requests=simulate(t,n=>result({out:'',ja:'',tone:'quiet',searchQuery:n===1?'猫的年龄':''}));
  assert.equal((await reply({web:{plan:true}})).searchQuery,'猫的年龄');
  assert.equal((await reply({proactive:true,audioOnly:true})).out,'');
  assert.equal(requests.length,2);
});

for(const [name,response,proactive=false] of [
  ['HTTP failure',()=>Response.json({error:{}},{status:503})],
  ['truncated output',()=>Response.json({status:'incomplete',output_text:'{'})],
  ['refusal',()=>Response.json({status:'completed',output:[{type:'message',content:[{type:'refusal',refusal:'declined'}]}]})],
  ['cancelled turn',ac=>{ac.abort();return result('discarded');}],
  ['broken proactive reply',()=>result('not JSON'),true]
]){
  test('DeepSeek skips retries on '+name,async t=>{
    const ac=new AbortController();
    const requests=simulate(t,()=>response(ac));
    await assert.rejects(reply({signal:ac.signal,proactive,audioOnly:proactive}));
    assert.equal(requests.length,1);
  });
}
