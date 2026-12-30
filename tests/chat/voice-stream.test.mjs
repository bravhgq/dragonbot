import test from 'node:test';
import assert from 'node:assert/strict';
import {readVoiceStream} from '../../src/chat/voice-stream.mjs';
import {phoneAnswer} from '../../src/chat/model.mjs';
import {configureProvider,forCall} from '../../src/chat/provider.mjs';
import {installCompanion} from '../../src/companion.mjs';

function sse(events){
  const input=events.map(event=>'event: '+event.type+'\r\ndata: '+JSON.stringify(event)+'\r\n\r\n').join('');
  return new Response(new ReadableStream({
    start(controller){
      for(const byte of new TextEncoder().encode(input))controller.enqueue(Uint8Array.of(byte));
      controller.close();
    }
  }),{headers:{'Content-Type':'text/event-stream; charset=utf-8'}});
}
const delta=(sequence_number,delta)=>({type:'response.output_text.delta',sequence_number,delta});
const final={type:'response.completed',response:{status:'completed',output:[{type:'message'}]}};

test('语音流按字节拆分，跳过推理与重复序号，完成后交回原始响应',async()=>{
  const drafts=[];
  const result=await readVoiceStream(sse([
    {type:'response.reasoning_text.delta',delta:'忽略'},
    delta(1,'{"searchQuery":"","tone":"warm","out":"周六'),
    delta(1,'重复'),delta(2,'去看车。"}'),final
  ]),draft=>drafts.push(draft));
  assert.deepEqual(drafts,[{tone:'warm',out:'周六',done:false},{tone:'warm',out:'周六去看车。',done:true}]);
  assert.deepEqual(result,final.response);
});

test('日语只在完整字符串闭合时预合成，转义引号和分片的 Unicode 不会截断句子',async()=>{
  const drafts=[],ja='行こうよ。「"海"」もいいね。';
  const chunks=['{"searchQuery":"","tone":"bright","ja":"行こうよ。','「\\','"海\\','"」もいい\\u30','6d。','"'];
  const events=chunks.map((chunk,i)=>delta(i+1,chunk));
  const preview={ja,tone:'bright',done:true};
  // 在中文字幕甚至还没开始生成时，日语草稿已经可用。
  await assert.rejects(readVoiceStream(sse(events),d=>drafts.push(d),undefined,'ja'),/incomplete/);
  assert.deepEqual(drafts,[preview]);
  drafts.length=0;
  const result=await readVoiceStream(sse([
    ...events,delta(7,',"out":"走吧。'),delta(8,'去海边也不错。"}'),final
  ]),d=>drafts.push(d),undefined,'ja');
  assert.deepEqual(drafts,[preview]);
  assert.deepEqual(result,final.response);
});

test('日语草稿拒绝搜索、非法语气、半句、无假名和错误字段，普通话也不误读 ja',async()=>{
  const line={searchQuery:'',tone:'warm',ja:'歩こう。',out:'走吧。'};
  const skip=()=>assert.fail('不应触发预合成');
  for(const text of [
    JSON.stringify({...line,searchQuery:'天气'}),JSON.stringify({...line,tone:'other'}),
    JSON.stringify({...line,ja:'一起走吧。'}),JSON.stringify({...line,ja:'あ'.repeat(111)}),
    JSON.stringify({...line,ja:'あ\ud800'}),'{"searchQuery":"","tone":"warm","out":"走吧。","ja":"歩こう。"}',
    '{"searchQuery":"","tone":"warm","ja":"歩こう。','{"searchQuery":"","tone":"warm","ja":"歩こう。\\u30'
  ])await readVoiceStream(sse([delta(1,text),final]),skip,undefined,'ja');
  await readVoiceStream(sse([delta(1,JSON.stringify(line)),final]),skip);
});

test('工具请求和不符合约定的台词都不提前配音',async()=>{
  for(const s of ['{"searchQuery":"查一下","tone":"warm","out":"试试"}','{"out":"顺序不对"}','{"searchQuery":"","tone":"other","out":"无效"}']){
    await readVoiceStream(sse([delta(1,s),final]),()=>assert.fail('不应该合成'));
  }
});

test('截断、失败、取消都不会返回成功',async()=>{
  for(const events of [[delta(1,'{}')],[{type:'error'}],[{type:'response.incomplete'}]]){
    await assert.rejects(readVoiceStream(sse(events),()=>{}),/incomplete/);
  }
  await assert.rejects(readVoiceStream(sse([final]),()=>{},AbortSignal.abort()),{name:'AbortError'});
});

installCompanion({id:'f'.repeat(32),name:'小蓝',personality:'虚构角色',voiceStyle:'轻快',callSource:'deepseek'});
configureProvider('',undefined,'fixture');
const ask=forCall(phoneAnswer);
const line={searchQuery:'',tone:'soft',ja:'ちょっと休もう。',out:'稍微休息一下吧。'};
const completed=reply=>({status:'completed',usage:{total_tokens:9},
  output:[{type:'message',content:[{type:'output_text',text:JSON.stringify(reply)}]}]});

function simulate(t,respond){
  const requests=[];
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    assert.equal(url,'https://api.deepseek.com/responses');
    const body=JSON.parse(init.body);
    assert.equal(body.text.format.name,'astra_phone_reply');
    requests.push(body);
    return respond(body,requests.length);
  });
  return requests;
}

test('DeepSeek 日语通话按约定顺序请求，预合成先于字幕，最后以完整响应为准',async t=>{
  const drafts=[];
  const requests=simulate(t,body=>{
    assert.equal(body.stream,true);
    const order=['searchQuery','tone','ja','out'];
    assert.deepEqual(body.text.format.schema.required,order);
    const background=body.input[1].content;
    const example=JSON.parse(background.slice(background.indexOf('{'))).本轮只返回JSON对象;
    assert.deepEqual(Object.keys(example),order);
    assert.ok(body.input[0].content.includes('字段示意：'+JSON.stringify(example)));
    assert.ok(body.input[0].content.includes('按 '+order.join('、')+' 的顺序输出'));
    const text=JSON.stringify(line),i=text.indexOf(',"out"');
    const events=[{type:'response.created'},delta(1,text.slice(0,i)),delta(2,text.slice(i)),
      {type:'response.output_text.done',text},{type:'response.completed',response:completed(line)}];
    return new Response(new ReadableStream({
      pull(controller){
        const event=events.shift();
        if(event.sequence_number===2)assert.deepEqual(drafts,[{ja:line.ja,tone:line.tone,done:true}]);
        controller.enqueue(new TextEncoder().encode('data: '+JSON.stringify(event)+'\n\n'));
        if(!events.length)controller.close();
      }
    },{highWaterMark:0}),{headers:{'content-type':'text/event-stream'}});
  });
  const reply=await ask('',[],'累了吗？',{language:'ja',onVoiceDraft:d=>drafts.push(d)});
  assert.equal(requests.length,1);
  assert.equal(drafts.length,1);
  assert.equal(reply.ja,line.ja);
  assert.equal(reply.out,line.out);
  assert.equal(reply.tokens,9);
});

test('日语草稿不能跳过最终校验，缺少字幕时只重试一次且不再流式预合成',async t=>{
  const drafts=[],invalid={...line,out:''},corrected={...line,ja:'休もうか。'};
  const requests=simulate(t,(_body,n)=>n===1?sse([delta(1,JSON.stringify(invalid)),
    {type:'response.completed',response:completed(invalid)}]):Response.json(completed(corrected)));
  const reply=await ask('',[],'累了吗？',{language:'ja',onVoiceDraft:d=>drafts.push(d)});
  assert.deepEqual(requests.map(r=>r.stream),[true,false]);
  assert.deepEqual(drafts,[{ja:line.ja,tone:line.tone,done:true}]);
  assert.equal(reply.ja,corrected.ja);
  assert.equal(reply.tokens,18);
});

test('无回调和主动搭话沿用非流式响应，日语检索计划不会触发预合成',async t=>{
  const plan={searchQuery:'天气',tone:'warm',ja:'',out:''};
  const requests=simulate(t,body=>body.stream?sse([delta(1,JSON.stringify(plan)),
    {type:'response.completed',response:completed(plan)}]):Response.json(completed(line)));
  const ctx={language:'ja',onVoiceDraft:()=>assert.fail('不应预合成')};
  await ask('',[],'累了吗？',{language:'ja'});
  await ask('',[],'',{...ctx,proactive:true,audioOnly:true});
  const reply=await ask('',[],'天气怎么样？',{...ctx,web:{plan:true}});
  assert.equal(reply.searchQuery,plan.searchQuery);
  assert.deepEqual(requests.map(r=>r.stream),[false,false,true]);
  for(const body of requests.slice(0,2))assert.deepEqual(body.text.format.schema.required,['out','ja','tone','searchQuery']);
});

test('中文通话不预读意外返回的日语，服务端回退到普通 JSON 时也只用最终结果',async t=>{
  const requests=simulate(t,(_body,n)=>n===1?sse([delta(1,JSON.stringify(line)),
    {type:'response.completed',response:completed(line)}]):Response.json(completed(line)));
  const onVoiceDraft=()=>assert.fail('不应预合成');
  assert.equal((await ask('',[],'累了吗？',{language:'zh',onVoiceDraft})).out,line.out);
  assert.equal((await ask('',[],'累了吗？',{language:'ja',onVoiceDraft})).ja,line.ja);
  assert.deepEqual(requests.map(r=>r.stream),[true,true]);
  assert.deepEqual(requests[0].text.format.schema.required,['searchQuery','tone','out']);
});
