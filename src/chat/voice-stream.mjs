// 仅把普通话台词送给本地预合成。正式播放仍由原有校验和通话状态决定。
function preview(text){
  const m=/^\s*\{\s*"searchQuery"\s*:\s*""\s*,\s*"tone"\s*:\s*"(warm|soft|bright|quiet|tease)"\s*,\s*"out"\s*:\s*"((?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[\da-fA-F]{4}))*)(")?/u.exec(text);
  if(!m)return;
  const out=JSON.parse('"'+m[2]+'"');
  if(!out.trim()||out.length>110||!out.isWellFormed())return;
  return {tone:m[1],out,done:!!m[3]};
}

export async function readVoiceStream(response,onDraft,signal){
  const decoder=new TextDecoder('utf-8',{fatal:true});
  let buffer='',text='',bytes=0,last=-1,previous;
  const reader=response.body.getReader();
  function consume(record){
    const data=record.split(/\r?\n/).filter(line=>line.startsWith('data:')).map(line=>line.slice(5).trimStart()).join('\n');
    if(!data)return;
    const event=JSON.parse(data);
    if(Number.isSafeInteger(event.sequence_number)){
      if(event.sequence_number<=last)return;
      last=event.sequence_number;
    }
    if(event.type==='response.output_text.delta'&&typeof event.delta==='string'){
      text+=event.delta;
      if(text.length>8192)throw Error('voice output size');
      const draft=preview(text);
      if(draft&&(draft.out!==previous?.out||draft.done!==previous?.done)){
        previous=draft;
        onDraft(draft);
      }
    }
    if(event.type==='response.completed'&&event.response?.status==='completed')return event.response;
    if(['response.failed','response.incomplete','error'].includes(event.type))throw Error('call incomplete');
  }
  try{
    for(;;){
      signal?.throwIfAborted();
      const {done,value}=await reader.read();
      signal?.throwIfAborted();
      bytes+=value?.byteLength??0;
      if(bytes>2*1024*1024)throw Error('voice stream size');
      buffer+=decoder.decode(value,{stream:!done});
      const records=buffer.split(/\r?\n\r?\n/);
      buffer=done?'':records.pop();
      for(const record of records){
        const result=consume(record);
        if(result)return result;
      }
      if(done)throw Error('call incomplete');
    }
  }finally{
    await reader.cancel().catch(()=>{});
    reader.releaseLock();
  }
}
