// Keyless, one-shot, read-only search. Do not pass in the chat client,
// account credentials, original transcript, attachments, or a tool name.
import {validateQuery,publicURL,titleOnly} from './web.mjs';
import {looksSecret} from '../memory/memory.mjs';

const endpoint='https://mcp.exa.ai/mcp';
const maxBytes=320*1024;
export class ExaError extends Error{
  constructor(reason,http=0){
    super('Exa '+reason);
    this.name='ExaError';this.reason=reason;this.http=http;
  }
}
function clean(value,n){
  return Array.from(String(value??'').replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/gu,' ')
    .replace(/\s+/gu,' ').trim()).slice(0,n).join('');
}
export function exaRequest(query,time,style='chat'){
  const safe=validateQuery(query);
  if(!safe)throw new ExaError('private');
  // Only a numeric calendar date is appropriate here. Never forward a
  // caller's free-form instructions as part of the ranking objective.
  const date=String(time??'').match(/^(\d{4})[年/-](\d{1,2})[月/-](\d{1,2})/)?.[0];
  const objective=[
    date?'日期 '+date+'。':'',
    '优先找直接回答问题的原始网页、作者、项目官网或权威机构。给出有依据的具体细节，核对日期、版本和适用范围。涉及现状的优先官网当前说明和 FAQ，同时检索合适的中英文原文。避免无关内容、营销页、搜索列表和重复页面。',
    style==='share'?'只找值得直接点开的具体作品、演示、图片或报道，时效问题选近期的新资料。':''
  ].join('');
  return {jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'web_search_exa',
    arguments:{query:safe,numResults:style==='detail'?6:5,objective}}};
}
export async function readBody(r){
  if(Number(r.headers.get('content-length'))>maxBytes||!r.body){
    await r.body?.cancel().catch(()=>{});
    throw new ExaError('invalid');
  }
  const chunks=[];
  let size=0;
  for await(const chunk of r.body){
    size+=chunk.byteLength;
    if(size>maxBytes)throw new ExaError('invalid');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}
function rpcResult(text){
  const raw=text.replace(/^\uFEFF/,'').trim();
  const packets=raw.startsWith('{')?[raw]:raw.split(/\r?\n\r?\n/).map(frame=>
    frame.split(/\r?\n/).filter(s=>s.startsWith('data:')).map(s=>s.slice(5).trimStart()).join('\n'));
  for(const packet of packets){
    if(!packet||packet==='[DONE]')continue;
    let value;
    try{value=JSON.parse(packet);}catch{continue;}
    if(value?.id!==1||value.jsonrpc!=='2.0')continue;
    const result=value.result;
    if(result?._meta?.['ai.exa/rateLimited']||value.error?.code===429)throw new ExaError('limit',429);
    if(value.error||result?.isError){
      const info=String(value.error?.message??result?.content?.[0]?.text??'');
      if(/rate.limit|daily limit|too many requests|\b429\b/i.test(info))throw new ExaError('limit',429);
      throw new ExaError('unavailable');
    }
    if(!Array.isArray(result?.content))throw new ExaError('invalid');
    return result.content;
  }
  throw new ExaError('invalid');
}

// 两个服务都只接受结果头部的公开网址。摘录、标题和模型生成的文字不能提供链接。
export function resultPage(rawURL,rawTitle,date,body){
  const url=publicURL(rawURL);
  if(!url||url.length>600||typeof body!=='string')return null;
  const title=titleOnly(rawTitle)||'网页原文';
  const published=typeof date==='string'?date.match(/^\d{4}-\d\d-\d\d/)?.[0]??'':'';
  const excerpt=clean(body.replace(/\[([^\]\n]{0,160})\]\(https?:\/\/[^\s]+\)/gi,'$1')
    .replace(/(?:https?:\/\/|www\.)[^\s<>"'，。！？；、）】]+/gi,' ')
    .replace(/[^\s@]+@[^\s@]+\.\S+/g,' '),3400);
  return excerpt.length>=8&&!looksSecret(excerpt)&&!looksSecret(title)?{url,title,published,excerpt}:null;
}
export function retryAfter(headers,ms,fallback=60000){
  const hint=headers.get('retry-after');
  const delay=/^\d+$/.test(hint??'')?Number(hint)*1000:Date.parse(hint)-ms;
  return ms+Math.max(1000,Number.isSafeInteger(delay)&&delay>0?delay:fallback);
}
export function exaPages(text){
  const pages=[],seen=new Set();
  for(const part of rpcResult(text)){
    if(part.type!=='text'||typeof part.text!=='string')continue;
    const body=part.text.replace(/\r\n?/g,'\n').trim();
    if(!body.startsWith('Title:')&&/(?:hit Exa.s free MCP rate limit|Daily Limit Reached)/i.test(body))throw new ExaError('limit',429);
    // Results are text records. Only use the provider's header URL, never
    // follow a link from a snippet. Nothing here is evaluated or fetched.
    for(const record of body.split(/\n\n---\n\n(?=Title: )/u)){
      const m=/^Title:[ \t]*([^\n]*)\nURL:[ \t]*(\S+)\n(?:Published(?: Date)?:[ \t]*([^\n]*)\n)?(?:Author:[^\n]*\n)?(?:Highlights|Text|Content):[ \t]*\n?([\s\S]+)$/u.exec(record.trim());
      if(!m)continue;
      const page=resultPage(m[2],m[1],m[3],m[4]);
      if(!page||seen.has(page.url))continue;
      seen.add(page.url);pages.push(page);
      if(pages.length>=6)return pages;
    }
  }
  return pages;
}

export function createExa({now=Date.now,send=globalThis.fetch}={}){
  let retryAt=0;
  const available=()=>now()>=retryAt;
  async function search(query,time,style,signal){
    signal?.throwIfAborted();
    const body=JSON.stringify(exaRequest(query,time,style));
    if(!available())throw new ExaError('cooldown',429);
    try{
      const deadline=AbortSignal.timeout(18000);
      const r=await send(endpoint,{method:'POST',redirect:'error',credentials:'omit',
        signal:signal?AbortSignal.any([signal,deadline]):deadline,headers:{'Content-Type':'application/json',
          Accept:'application/json, text/event-stream','MCP-Protocol-Version':'2025-06-18'},body});
      if(!r.ok){
        await r.body?.cancel().catch(()=>{});
        signal?.throwIfAborted();
        if(r.status===429){
          retryAt=Math.max(retryAt,retryAfter(r.headers,now()));
          throw new ExaError('limit',429);
        }
        throw new ExaError(r.status===403?'denied':'unavailable',r.status);
      }
      const text=await readBody(r);
      signal?.throwIfAborted();
      return exaPages(text);
    }catch(e){
      signal?.throwIfAborted();
      if(e instanceof ExaError){
        if(e.reason==='limit'&&available())retryAt=now()+60000;
        throw e;
      }
      throw new ExaError(e?.name==='TimeoutError'?'timeout':'unavailable');
    }
  }
  return {search,available};
}
