import test from 'node:test';
import assert from 'node:assert/strict';
import {readVoiceStream} from '../../src/chat/voice-stream.mjs';

function sse(events){
  const input=events.map(event=>'event: '+event.type+'\r\ndata: '+JSON.stringify(event)+'\r\n\r\n').join('');
  return new Response(new ReadableStream({
    start(controller){
      for(const byte of new TextEncoder().encode(input))controller.enqueue(Uint8Array.of(byte));
      controller.close();
    }
  }));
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
