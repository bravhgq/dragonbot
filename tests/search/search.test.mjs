import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createSearch} from '../../src/search/search.mjs';
import {createExa} from '../../src/search/exa.mjs';
import {engineName,groundExa,webPlan} from '../../src/search/web.mjs';

const deepseekKey='offline-deep-fixture';
const start=new Date(2026,11,31,23,59).getTime();
const url='https://observatory.example.org/sun/42';
const item={url:url+'?utm_source=news',title:'太阳黑子观测',date:'2026-12-19T08:00:00+08:00',
  summary:'磁场让黑子看上去很暗。[错误的链接](https://ignored.example.org/fake)',snippet:'另一份有依据的新闻摘要'};
const other={url:'https://article.example.org/2',title:'备用页面',published:'',excerpt:'这是一份备用资料的摘要。'};
const reply=(results=[item])=>Response.json({type:'text',results});
function fixture(options={}){
  let ms=start;
  const calls=[],fallback=[];
  const client=createSearch({deepseekKey,now:()=>ms,
    send:async(endpoint,init)=>{calls.push({endpoint,init});return reply();},
    exa:{available:()=>true,search:async(...args)=>{fallback.push(args);return [other];}},
    ...options});
  return {client,calls,fallback,tick:delta=>ms+=delta};
}
function temporary(t){
  const folder=mkdtempSync(join(tmpdir(),'dragonbot-search-'));
  t.after(()=>rmSync(folder,{recursive:true,force:true}));
  return folder;
}

test('官网只接收公开检索词，结果沿用原有证据和网址校验',async()=>{
  const {client,calls,fallback}=fixture();
  const pages=await client.search(' 观测站   黑子 ', '原始对话和私聊记录','chat');
  assert.equal(client.name,'DeepSeek');
  assert.equal(calls.length,1);assert.equal(fallback.length,0);
  const {endpoint,init}=calls[0];
  assert.equal(endpoint,'https://api.deepseek.com/v1/tools/search');
  assert.equal(init.method,'POST');assert.equal(init.credentials,'omit');assert.equal(init.redirect,'error');
  assert.deepEqual(init.headers,{'Content-Type':'application/json',Authorization:'Bearer '+deepseekKey});
  assert.deepEqual(JSON.parse(init.body),{query:'观测站 黑子',count:8,need_content:false});
  assert.deepEqual(pages,[{url,title:item.title,published:'2026-12-19',excerpt:'磁场让黑子看上去很暗。错误的链接'}]);
  assert.equal(groundExa(pages,[{ref:1,basis:'磁场让黑子',fact:'黑子看起来很暗。'}]).links[0].url,url);
  assert.deepEqual(client.usage(),{used:1,limit:100});
  for(const q of ['','私人邮箱 someone@example.org','sk-'+'x'.repeat(30),'http://127.0.0.1','file:///secret','字'.repeat(301)])
    await assert.rejects(client.search(q),{reason:'private'});
  assert.equal(calls.length,1);assert.equal(fallback.length,0);
});

test('去重和过滤在计费之后，未通过校验的网页不会被引用',async()=>{
  const invalid=[null,{...item,url:'http://localhost/'},{...item,url:url+'?access_token=1'},
    {...item,summary:'sk-'+'x'.repeat(32)},{...item,url:'javascript:alert(1)'}];
  const x=fixture({send:async()=>reply([...invalid,item,item,{...item,url:other.url,summary:''}])});
  const pages=await x.client.search('查询一');
  assert.deepEqual(pages.map(v=>v.url),[url,other.url]);assert.equal(pages[1].excerpt,item.snippet);
  const y=fixture({send:async()=>reply(invalid)});
  assert.deepEqual(await y.client.search('查询二'),[other]);
  assert.equal(y.client.usage().used,1);
  const z=fixture({send:async()=>reply([])});
  assert.deepEqual(await z.client.search('查询三'),[other]);
  assert.equal(z.client.usage().used,0);
});

test('无凭据、非 DeepSeek 密钥和手动选择 Exa 都不会调用付费接口',async()=>{
  for(const key of ['',null,'sk-proj-fixture','sk-svcacct-fixture','sk-admin-fixture','bad\r\nkey']){
    const x=fixture({deepseekKey:key});
    assert.equal(x.client.name,'Exa');
    assert.deepEqual(await x.client.search('观测站'),[other]);
    assert.equal(x.calls.length,0);assert.equal(x.fallback.length,1);
  }
  const x=fixture(),data={searchEngine:'exa'};
  const command=text=>webPlan(data,text,false,1,x.client).local;
  assert.equal(engineName(data,x.client),'DeepSeek');
  assert.match(command('/搜索引擎 Exa'),/搜索引擎 · Exa/);
  assert.equal(data.exaOnly,true);
  await x.client.search('观测站','','chat',data.exaOnly);
  assert.equal(x.calls.length,0);
  assert.match(command('/搜索引擎 DeepSeek'),/DeepSeek.*0\/100/);
  await x.client.search('观测站','','chat',data.exaOnly);
  assert.equal(x.calls.length,1);
  assert.match(command('/联网'),/DeepSeek.*1\/100/);
  assert.match(command('/搜索引擎 OpenAI'),/搜索引擎 · OpenAI/);
  assert.match(webPlan(data,'/搜索引擎 DeepSeek',false).local,/没有配置/);
  assert.equal(engineName(data,x.client),'OpenAI');
});

test('同一个公开问题合并并发请求，缓存过期或清空后重新获取',async()=>{
  const x=fixture();
  const [a,b]=await Promise.all([x.client.search('天气  预报'),x.client.search('天气 预报')]);
  a[0].url='https://bad.example.org';
  assert.equal(b[0].url,url);
  assert.equal((await x.client.search('天气 预报'))[0].url,url);
  assert.equal(x.calls.length,1);
  x.tick(180000);await x.client.search('天气 预报');
  assert.equal(x.calls.length,2);
  x.client.clear();await x.client.search('天气 预报');
  assert.equal(x.calls.length,3);
  let resolve;
  const y=fixture({send:()=>new Promise(done=>{resolve=done;})});
  const running=y.client.search('清空后不能重新转发这条');
  y.client.clear();
  resolve(reply([]));
  assert.deepEqual(await running,[]);assert.equal(y.fallback.length,0);
});

test('取消前不发请求，取消已发出的请求不冒领退款，也不触发回退或冷却',async()=>{
  const cancelled=new AbortController();
  cancelled.abort();
  let count=0;
  const x=fixture({limit:2,send:async(_,opts)=>{
    if(++count===1)return new Promise((_,reject)=>{
      opts.signal.addEventListener('abort',()=>reject(opts.signal.reason),{once:true});
    });
    return reply();
  }});
  const run=signal=>x.client.search('观测站',null,'chat',false,signal);
  await assert.rejects(run(cancelled.signal),{name:'AbortError'});
  assert.equal(count,0);assert.equal(x.client.usage().used,0);
  const current=new AbortController(),pending=run(current.signal);
  current.abort();
  await assert.rejects(pending,{name:'AbortError'});
  assert.equal(x.client.usage().used,1);assert.equal(x.fallback.length,0);
  assert.equal((await run())[0].url,url);
  assert.equal(count,2);assert.equal(x.client.usage().used,2);
});

test('Exa 只在所有等待者都取消后中止，迟到的限流不能影响新任务',async()=>{
  let signal,count=0;
  const finish=Promise.withResolvers();
  const exa=createExa({send:async(_,opts)=>{
    signal=opts.signal;
    if(++count===1)return finish.promise;
    return Response.json({id:1,jsonrpc:'2.0',result:{content:[]}});
  }});
  const x=fixture({exa});
  const run=signal=>x.client.search('观测站',null,'chat',true,signal);
  const a=new AbortController(),b=new AbortController();
  const p=run(a.signal),q=run(b.signal);
  a.abort();await assert.rejects(p,{name:'AbortError'});
  assert.equal(count,1);assert.equal(signal.aborted,false);
  b.abort();await assert.rejects(q,{name:'AbortError'});
  assert.equal(signal.aborted,true);
  finish.resolve(new Response(null,{status:429}));
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(exa.available(),true);
  assert.deepEqual(await run(),[]);assert.equal(count,2);
  assert.equal(x.client.usage().used,0);
});

test('默认每日上限是 100 次，超过上限只查 Exa，原服务不可用就停止',async()=>{
  const x=fixture();
  for(let i=0;i<101;i++)await x.client.search('测试第 '+i+' 期');
  assert.equal(x.calls.length,100);assert.equal(x.fallback.length,1);
  assert.deepEqual(x.client.usage(),{used:100,limit:100});
  const y=fixture({limit:0,exa:{available:()=>false}});
  assert.equal(y.client.available(),false);
  await assert.rejects(y.client.search('不要超出限额'),{reason:'cooldown'});
  assert.equal(y.calls.length,0);
});

test('同一数据目录的独立实例共享额度，重启仍有效，本地跨日重置，只保存日期和次数',async t=>{
  const folder=temporary(t);
  const x=fixture({folder,limit:1}),y=fixture({folder,limit:1});
  const [a,b]=await Promise.all([x.client.search('公开问题甲'),y.client.search('公开问题乙')]);
  assert.equal(a[0].url,url);assert.equal(b[0].url,other.url);
  assert.deepEqual(readdirSync(folder),['search-budget.json']);
  assert.deepEqual(JSON.parse(readFileSync(join(folder,'search-budget.json'),'utf8')),{day:20261231,used:1});
  const z=fixture({folder,limit:1});
  assert.deepEqual(await z.client.search('公开问题丙'),[other]);assert.equal(z.calls.length,0);
  z.tick(60000);
  assert.equal(z.client.usage().used,0);
  await z.client.search('公开问题丁');assert.equal(z.calls.length,1);
  assert.deepEqual(JSON.parse(readFileSync(join(folder,'search-budget.json'),'utf8')),{day:20270101,used:1});
});

test('账本损坏时停止付费请求。前一天未完成的请求不影响新一天',async t=>{
  const folder=temporary(t);
  let finished;
  const x=fixture({folder,limit:1,send:()=>new Promise(resolve=>{finished=resolve;})});
  const yesterday=x.client.search('昨天的问题');
  x.tick(60000);
  const y=fixture({folder,limit:1});y.tick(60000);
  await y.client.search('新的一天');
  finished(reply([]));await yesterday;
  assert.equal(y.client.usage().used,1);
  writeFileSync(join(folder,'search-budget.json'),'{');
  assert.equal(y.client.usage().unavailable,true);
  assert.deepEqual(await y.client.search('新问题'),[other]);
  assert.equal(y.calls.length,1);
});

test('尊重两个服务各自的 Retry-After，回退请求不转发密钥或服务报错',async()=>{
  let ms=start,deep=0;
  const requests=[],now=()=>ms;
  const exa=createExa({now,send:async(endpoint,init)=>{
    requests.push({endpoint,init});
    return new Response('untrusted diagnostics',{status:429,headers:{'Retry-After':'180'}});
  }});
  const client=createSearch({deepseekKey,now,exa,send:async()=>{
    if(++deep>1)return reply();
    return new Response('private error',{status:429,headers:{'Retry-After':'120'}});
  }});
  await assert.rejects(client.search('第一个问题'),{reason:'limit'});
  assert.equal(client.usage().used,0);
  assert.equal(client.available(),false);
  assert.equal(requests[0].endpoint,'https://mcp.exa.ai/mcp');
  assert.doesNotMatch(JSON.stringify(requests),/offline-deep-fixture|Authorization|private error/i);
  ms+=119999;
  await assert.rejects(client.search('另一条'),{reason:'cooldown'});
  assert.equal(deep,1);assert.equal(requests.length,1);
  ms++;
  assert.equal(client.available(),true);assert.equal(client.available(true),false);
  assert.equal((await client.search('恢复查询'))[0].url,url);
  assert.equal(deep,2);assert.equal(requests.length,1);
});

test('余额不足时提示临时回退，等退避期结束且有新查询才恢复 DeepSeek',async()=>{
  for(const [hint,wait] of [[null,300000],['600',600000],['9'.repeat(80),300000]]){
    let deep=0;
    const x=fixture({send:async()=>++deep===1?new Response('private',{status:402,
      headers:hint?{'Retry-After':hint}:{}}):reply()});
    const data={searchEngine:'exa'};
    const status=cmd=>webPlan(data,cmd,false,1,x.client).local;
    assert.deepEqual(await x.client.search('问题一'),[other]);
    x.client.clear();
    for(const cmd of ['/联网','/搜索引擎']){
      assert.match(status(cmd),/余额不足.*暂用 Exa.*分钟后/);
      assert.doesNotMatch(status(cmd),/private|offline-deep-fixture/);
    }
    assert.doesNotMatch(webPlan({...data,exaOnly:true},'/联网',false,1,x.client).local,/余额不足/);
    x.tick(wait-1);
    assert.deepEqual(await x.client.search('问题二'),[other]);
    assert.equal(deep,1);assert.equal(x.client.usage().used,0);
    x.tick(1);
    assert.doesNotMatch(status('/联网'),/余额不足/);
    assert.equal(deep,1);
    assert.equal((await x.client.search('问题三'))[0].url,url);
    assert.equal(deep,2);assert.equal(x.client.usage().used,1);
  }
  for(const status of [401,403]){
    let count=0;
    const x=fixture({send:async()=>{count++;return new Response(null,{status});}});
    await x.client.search('授权异常');x.tick(48*3600000);
    await x.client.search('新问题');
    assert.equal(count,1);
    assert.match(webPlan({searchEngine:'exa'},'/联网',false,1,x.client).local,/授权失败.*检查搜索密钥/);
  }
});

test('网络故障、余额不足或服务异常只回退一次，请求本身被拒绝则停止',async()=>{
  for(const fail of [
    ()=>{throw new Error('diagnostic');},
    ...[401,402,408,500,503].map(status=>()=>new Response('diagnostic',{status}))
  ]){
    let count=0;
    const x=fixture({send:async()=>{count++;return fail();}});
    assert.deepEqual(await x.client.search('公开问题'),[other]);
    assert.equal(x.client.usage().used,0);assert.equal(count,1);assert.equal(x.fallback.length,1);
  }
  const y=fixture({send:async()=>new Response('rejected',{status:400})});
  await assert.rejects(y.client.search('未通过的问题'),{reason:'denied'});
  assert.equal(y.fallback.length,0);assert.equal(y.client.usage().used,0);
  const z=fixture({send:async()=>new Response('x'.repeat(340000))});
  assert.deepEqual(await z.client.search('响应过大'),[other]);
  assert.equal(z.client.usage().used,1);
});
