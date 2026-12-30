import {createHash} from 'node:crypto';
import {deepseekEndpoint} from '../companion.mjs';
import {apiFetch} from '../subscription/network.mjs';
import {parseVideoLink,validBV} from '../bilibili/bili-web.mjs';
import {validateQuery,waitForSearch} from './web.mjs';
import {createExa,ExaError,readBody,resultPage,retryAfter} from './exa.mjs';
import {searchBudget} from './budget.mjs';

const endpoint=deepseekEndpoint+'/v1/tools/search';
const minute=60000;

function pagesOf(results,video){
  const pages=[],seen=new Set();
  for(const item of results){
    if(!item||typeof item.title!=='string')continue;
    const summary=typeof item.summary==='string'?item.summary.trim():'';
    const page=resultPage(item.url,item.title,item.date,summary.length>=8?summary:item.snippet);
    if(!page||seen.has(page.url))continue;
    if(video&&!validBV(parseVideoLink(page.url)?.bvid))continue;
    seen.add(page.url);
    pages.push(page);
    if(pages.length===(video?12:6))break;
  }
  return pages;
}

// 只有官方 DeepSeek 密钥能进入这个请求。原问题、定位、聊天记录及附件均不传。
export function createSearch({deepseekKey='',folder,limit=100,now=Date.now,
  send=(url,options)=>apiFetch('deepseek',url,options),exa=createExa({now})}={}){
  const deep=typeof deepseekKey==='string'&&/^[\x21-\x7e]{1,4096}$/.test(deepseekKey)&&!/^sk-(proj|svcacct|admin)-/.test(deepseekKey);
  if(!Number.isSafeInteger(limit)||limit<0)limit=100;
  const budget=searchBudget(folder,limit,now);
  let retryAt=0,pauseReason;
  function defer(until,reason){
    if(until>retryAt){retryAt=until;pauseReason=reason;}
  }
  function pause(){
    const delay=retryAt-now();
    if(delay>0)return {reason:pauseReason,minutes:Number.isFinite(delay)?Math.ceil(delay/minute):null};
  }
  const ready=exaOnly=>deep&&!exaOnly&&now()>=retryAt;
  const available=exaOnly=>exa.available()||(ready(exaOnly)&&budget.usage().used<limit);
  const pending=new Map(),cache=new Map();

  async function lookup(query,time,style,exaOnly,signal){
    const video=style==='video';
    const refund=ready(exaOnly)&&budget.reserve();
    if(refund){
      let charged=false,responded=false;
      try{
        // site: 按域名限定；视频路径和 BV 号在返回后单独校验。
        const target=video?query.replace(/^site:www\.bilibili\.com\/video\/ /,'site:www.bilibili.com '):query;
        const r=await send(endpoint,{method:'POST',redirect:'error',credentials:'omit',
          signal:AbortSignal.any([signal,AbortSignal.timeout(9000)]),headers:{'Content-Type':'application/json',Authorization:'Bearer '+deepseekKey},
          body:JSON.stringify({query:target,count:video?16:8,need_content:false})});
        responded=true;
        if(r.status===200){
          // 收到成功状态后，只有确认原始结果为空才退还。解析失败和本地过滤不放大预算。
          charged=true;
          const data=JSON.parse(await readBody(r));
          if(!Array.isArray(data?.results))throw Error('search response');
          charged=data.results.length>0;
          const pages=pagesOf(data.results,video);
          if(pages.length)return pages;
        }else{
          await r.body?.cancel().catch(()=>{});
          if(signal.aborted)return [];
          // 审核或请求参数被拒绝时，不把同一问题转发给另一服务。
          if(r.status===400||r.status===413)throw new ExaError('denied',r.status);
          if(r.status===401||r.status===403)defer(Infinity,'access');
          else if(r.status===402)defer(retryAfter(r.headers,now(),5*minute),'balance');
          else defer(retryAfter(r.headers,now()),r.status===429?'limit':'unavailable');
        }
      }catch(e){
        if(signal.aborted)return [];
        if(e instanceof ExaError&&e.reason==='denied')throw e;
        defer(now()+minute,'unavailable');
      }finally{
        // 取消时若请求已经发出且没有收到状态，保守保留本次占用。
        if(!charged&&(responded||!signal.aborted))refund();
      }
    }
    // 清空或断开后，旧请求不能再触发新的外部查询。
    if(signal.aborted)return [];
    if(!exa.available())throw new ExaError('cooldown',429);
    try{return await exa.search(query,time,video?'share':style,signal);}
    catch(e){if(signal.aborted)return [];throw e;}
  }

  function forget(key){
    clearTimeout(cache.get(key)?.timer);
    cache.delete(key);
  }
  async function search(value,time,style='chat',exaOnly=false,signal){
    signal?.throwIfAborted();
    const query=validateQuery(value);
    if(!query)throw new ExaError('private');
    if(!['detail','share','video'].includes(style))style='chat';
    const key=createHash('sha256').update(JSON.stringify([query,style,!!exaOnly])).digest('hex');
    const saved=cache.get(key);
    if(saved&&now()>=saved.at&&now()-saved.at<saved.ttl)return structuredClone(saved.pages);
    if(saved)forget(key);
    let job=pending.get(key);
    if(!job){
      job={controller:new AbortController(),waiters:0};
      pending.set(key,job);
      job.task=lookup(query,time,style,exaOnly,job.controller.signal).then(pages=>{
        if(job.controller.signal.aborted)return [];
        if(pending.get(key)===job){
          const item={pages,at:now(),ttl:pages.length?3*minute:30000};
          item.timer=setTimeout(()=>cache.delete(key),item.ttl).unref();
          cache.set(key,item);
          if(cache.size>32)forget(cache.keys().next().value);
        }
        return pages;
      }).finally(()=>{if(pending.get(key)===job)pending.delete(key);});
    }
    // QQ 和通话可以共用同一次查询。只有最后一位等待者离开才能取消底层请求。
    job.waiters++;
    const leave=()=>{
      if(--job.waiters===0&&pending.get(key)===job){
        pending.delete(key);
        job.controller.abort();
      }
    };
    return structuredClone(await waitForSearch(job.task,signal,leave));
  }
  return {name:deep?'DeepSeek':'Exa',search,available,usage:budget.usage,pause,
    clear(){
      for(const key of cache.keys())forget(key);
      for(const job of pending.values())job.controller.abort();
      pending.clear();
    }};
}
