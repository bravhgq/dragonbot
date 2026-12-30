// 只预合成本轮指定的台词字段。日语等完整字符串，普通话沿用分段草稿。
function preview(text,language){
  const m=/^\s*\{\s*"searchQuery"\s*:\s*""\s*,\s*"tone"\s*:\s*"(warm|soft|bright|quiet|tease)"\s*,\s*"(out|ja)"\s*:\s*"((?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[\da-fA-F]{4}))*)(")?/u.exec(text);
  if(!m)return;
  const [,tone,field,raw,closed]=m;
  if(language==='ja'?field!=='ja'||!closed:field!=='out')return;
  const line=JSON.parse('"'+raw+'"');
  if(!line.trim()||line.length>110||!line.isWellFormed())return;
  if(language==='ja')return /[ぁ-んァ-ヿ]/u.test(line)?{ja:line,tone,done:true}:undefined;
  return {tone,out:line,done:!!closed};
}

export async function readVoiceStream(response,onDraft,signal,language='zh'){
  const decoder=new TextDecoder('utf-8',{fatal:true});
  let buffer='',text='',bytes=0,last=-1,previous,finished=false;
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
      // 台词字段闭合后不再解析草稿，完整响应仍交给原有逻辑校验。
      const draft=finished?null:preview(text,language);
      if(draft&&(draft.done||draft.out!==previous)){
        previous=draft.out;
        finished=draft.done;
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
