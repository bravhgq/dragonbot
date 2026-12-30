import {cleanEnvironment,CodexSession,classify} from './codex.mjs';
import {normalizeProxy,resolveProxy} from './proxy.mjs';
import {readProxy,saveProxy} from './proxy-settings.mjs';
import {subscriptionText} from './text.mjs';
import {officialEndpoint} from '../companion.mjs';
import {apiRoute,networkFailure} from './network.mjs';

async function checkApi(proxy,system){
  const url=officialEndpoint+'/models';
  let source;
  try{
    const route=await apiRoute('api',url,{proxy,system});
    source=route.source;
    const start=performance.now();
    const res=await route.fetch(url,{method:'GET',redirect:'error',signal:AbortSignal.timeout(12000)});
    await res.body?.cancel().catch(()=>{});
    // No key is sent. A 401 is the expected reply to an anonymous request.
    // Region, gateway and rate-limit errors must not appear as a green test.
    if(res.status===401||res.ok)return {ok:true,proxy,source,ms:Math.round(performance.now()-start)};
    const reason=networkFailure({http:res.status})||({403:'access',429:'limit'})[res.status]||'service';
    return {ok:false,source,reason};
  }catch(error){return {ok:false,source,reason:networkFailure(error)||'connection'};}
}

// Only the local desktop helper can invoke this. Opening preferences and
// saving a choice must never run a model turn. A test never changes the file.
export async function proxyAction({action,proxy:input,target='subscription'},{root,system,find,launch}={}){
  let proxy;
  if(action==='proxyRead'){
    try{proxy=readProxy(root);}catch{return {ok:false,reason:'storage'};}
  }else{
    if(!['proxySave','proxyTest'].includes(action)||!input)return {ok:false,reason:'invalid'};
    try{proxy=normalizeProxy(input);}catch{return {ok:false,reason:'invalid'};}
    // 旧面板或尚未完成首次读取的面板没有此字段，不能因此解除订阅的代理限制。
    if(!Object.hasOwn(proxy,'strictSubscription')){
      try{
        if(readProxy(root).strictSubscription)proxy.strictSubscription=true;
      }catch{
        // 允许重新保存以修复损坏的文件。无法确认当前策略时，订阅检测必须先停止。
        if(action==='proxyTest'&&target==='subscription')return {ok:false,reason:'storage'};
      }
    }
  }
  if(action==='proxyTest'){
    if(target==='api')return checkApi(proxy,system);
    if(target!=='subscription')return {ok:false,reason:'invalid'};
  }
  const route=await resolveProxy(proxy,cleanEnvironment(),system,action==='proxyTest'?target:undefined);
  const {source}=route;
  if(action==='proxySave'){
    try{saveProxy(proxy,root);}catch{return {ok:false,reason:'storage'};}
  }
  if(action!=='proxyTest')return {ok:true,proxy,source};
  if(route.blocked)return {ok:false,source,reason:'proxy'};

  // A cached model list or an open proxy port does not prove text replies
  // work. Use the same isolated turn as a subscription call, without history.
  const start=performance.now();
  try{
    const client=new CodexSession({find,launch,proxyRoute:route});
    // 首次检测还要加载账号、创建临时线程，再等待模型回复。
    await subscriptionText({input:'请只回复 OK'},{client,timeout:40000});
    return {ok:true,proxy,source,ms:Math.round(performance.now()-start)};
  }catch(error){
    return {ok:false,source,reason:classify(error).subscription};
  }
}
