import {test} from 'node:test';
import {strict as assert} from 'node:assert';
import {randomBytes} from 'node:crypto';
import {mkdtempSync,rmSync,readFileSync,readdirSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createDialogue} from '../../src/chat/dialogue.mjs';
import {createExa,exaPages,exaRequest} from '../../src/search/exa.mjs';
import {createSearch} from '../../src/search/search.mjs';
import {readExa} from '../../src/chat/model.mjs';
import {initial} from '../../src/memory/memory.mjs';
import {openVault} from '../../src/memory/vault.mjs';
import {webPlan,wantsCitation,groundExa,readWebResult} from '../../src/search/web.mjs';

const url='https://obs.example.org/photo/blue';
const title='观测站的蓝星图';
const time='2026/12/16 12:32:00';
const excerpt='这张照片拍到了蓝色的恒星，最新底片在 12 月 9 日公开。';
const entry=(source=url,content=excerpt)=>'Title: '+title+'\nURL: '+source+'\nPublished: 2026-12-09T00:00:00Z\nAuthor: N/A\nHighlights:\n'+content;
const event=(text,id=1)=>JSON.stringify({jsonrpc:'2.0',id,result:{content:[{type:'text',text}]}});
const pages=exaPages(event(entry()));
const points=[{ref:1,basis:'照片拍到了蓝色的恒星',fact:'这张照片里的恒星是蓝色的。'}];
const source=()=>({points,usage:{input:50,written:0,cached:0},tokens:75});
const speech=()=>({paragraphs:['这颗星蓝得真漂亮。'],usage:{input:15,written:0,cached:0},tokens:32});
const at=(hour,min=0)=>new Date(2026,11,16,hour,min).getTime();

test('Exa receives a single validated public query, a date and a fixed objective. Never a private client or credentials',async()=>{
  let requests=0;
  const client=createExa({send:async(endpoint,o)=>{
    requests++;
    assert.equal(endpoint,'https://mcp.exa.ai/mcp');
    assert.equal(o.redirect,'error');assert.equal(o.credentials,'omit');
    assert.equal(o.method,'POST');
    assert.deepEqual(Object.keys(o.headers).sort(),['Accept','Content-Type','MCP-Protocol-Version']);
    const body=JSON.parse(o.body);
    assert.equal(body.method,'tools/call');assert.equal(body.params.name,'web_search_exa');
    assert.deepEqual(Object.keys(body.params.arguments).sort(),['numResults','objective','query']);
    assert.equal(body.params.arguments.query,'天文台的公开图片');
    assert.match(body.params.arguments.objective,/2026\/12\/16/);
    assert.doesNotMatch(o.body,/12:32|隐私|secret|base64|history|notes|owner|qq\.com|图片身份/);
    return new Response('event: message\r\ndata: '+event(entry())+'\r\n\r\n');
  }});
  const result=await client.search('天文台的公开图片',time+' 私人隐私',{history:['secret']});
  assert.deepEqual(result,pages);
  for(const q of ['','隐私邮箱 me@example.org','192.168.3.8','http://localhost/path','sk-'+'a'.repeat(32),'字'.repeat(301)]){
    assert.throws(()=>exaRequest(q,time),/private/);
    await assert.rejects(client.search(q,time),/private/);
  }
  assert.equal(requests,1);
});
test('JSON and SSE responses parse only inspected result headers and ignore other frames or links in snippets',()=>{
  const content=[entry(url+'?utm_source=tracking&trk=public_post_comment-text',excerpt+' [另一个网页](https://third.example.org/ignored)'),
    entry(),entry('http://localhost/a'),entry('https://obs.example.org/b?token=abc'),
    entry('https://multimedia.nt.qq.com.cn/path'),entry('https://obs.example.org/p2','sk-'+'x'.repeat(27)),
    entry('https://obs.example.org/p3','第二个网页的材料很详细，适合测试。')].join('\n\n---\n\n');
  const body=event(content);
  const sse=': keep-alive\n\nevent: message\ndata: '+event(entry('https://other.example.org/news'),55)+'\n\n'+
    'event: message\ndata: '+body+'\n\ndata: [DONE]\n\n';
  const items=exaPages(sse);
  assert.deepEqual(items,exaPages(body));
  assert.deepEqual(items.map(item=>item.url),[url,'https://obs.example.org/p3']);
  assert.equal(items[0].published,'2026-12-09');
  assert.doesNotMatch(items[0].excerpt,/third\.example|utm_source/);
  assert.throws(()=>exaPages('not JSON'),/invalid/);
  assert.throws(()=>exaPages(event(entry(),42)),/invalid/);
  assert.deepEqual(exaPages(event('No results')),[]);
  assert.throws(()=>exaPages(JSON.stringify({id:1,jsonrpc:'2.0',result:{_meta:{'ai.exa/rateLimited':true}}})),/limit/);
});
test('Rate limits block repeated calls until Retry-After. Other errors never retry, redirect or disclose provider text',async()=>{
  let ms=at(12),count=0;
  const client=createExa({now:()=>ms,send:async()=>{
    count++;
    if(count===1)return new Response('private server diagnostic',{status:429,headers:{'retry-after':'120'}});
    return new Response(event(entry()));
  }});
  await assert.rejects(client.search('天气',time),e=>e.reason==='limit'&&e.http===429);
  ms+=119999;assert.equal(client.available(),false);
  await assert.rejects(client.search('天气',time),/cooldown/);assert.equal(count,1);
  ms++;assert.equal(client.available(),true);
  assert.equal((await client.search('天气',time)).length,1);assert.equal(count,2);
  for(const get of [()=>new Response('private text',{status:403}),()=>new Response('junk'),
    ()=>new Response('x'.repeat(340000)),()=>new Response('private info',{status:500}),
    ()=>{throw new DOMException('private diagnosis','TimeoutError');}]){
    let attempted=0;
    const e=createExa({send:async()=>{attempted++;return get();}});
    await assert.rejects(e.search('天气',time),err=>err.name==='ExaError'&&!err.message.includes('private'));
    assert.equal(attempted,1);
  }
});
test('Reader cannot invent a document, cite a different excerpt, introduce a link or change a number',()=>{
  const result=groundExa(pages,points);
  assert.equal(result.verified,true);
  assert.equal(result.plain,points[0].fact);
  assert.equal(result.out,points[0].fact+'\n'+url);
  assert.deepEqual(result.links,[{url,title}]);
  for(const delta of [{ref:0},{ref:2},{ref:'1'},{basis:'完全不同的句子'},{basis:''},{fact:'含链接 https://bad.example.org'},
    {fact:'发布日期是2029年。'},{fact:''},{fact:'联系方式 user@host.example'},{fact:'多给一个来源 [1]'}]){
    assert.equal(groundExa(pages,[{...points[0],...delta}]).verified,false);
  }
  assert.equal(groundExa(pages,[...points,...points],'share').verified,false);
  assert.equal(groundExa(pages,[]).verified,false);
});
test('Public evidence extraction has no tool access, chat persona, conversation or private notes',async t=>{
  t.mock.method(globalThis,'fetch',async(endpoint,o)=>{
    assert.equal(endpoint,'https://api.openai.com/v1/responses');
    assert.equal(o.headers.Authorization,'Bearer fake-key');
    const request=JSON.parse(o.body);
    assert.equal(request.tools,undefined);assert.equal(request.store,false);
    assert.equal(request.text.format.name,'source_digest');
    assert.equal(request.text.format.strict,true);
    assert.doesNotMatch(o.body,/私人历史|私聊备注|靠窗的椅子|fake-key|photo\/blue|base64/);
    assert.match(o.body,/蓝色的恒星/);
    return Response.json({status:'completed',usage:{total_tokens:21},output:[
      {type:'message',content:[{text:JSON.stringify({points})}]}]});
  });
  const r=await readExa('fake-key','天文照片',time,'chat',[{...pages[0],history:'私人历史',notes:'私聊备注'}]);
  assert.deepEqual(r.points,points);assert.equal(r.tokens,21);
});

function setup(extra={},seed={}){
  let saved={...initial(at(8)),checkAt:at(9),turns:[],...seed};
  let x,id=0,clock=at(10),retrieved=0;
  const calls=[],sent=[],sources=[],states=[],questions=[];
  const settings={
    owner:'owner',now:()=>clock,openStorage:()=>({load:()=>structuredClone(saved),save:v=>{saved=structuredClone(v);}}),
    exa:{available:()=>true,search:async(...args)=>{calls.push(args);return pages;}},
    ask:async(_h,t,c)=>{
      if(c.mode==='active')return {out:'',browse:'space',tokens:5};
      questions.push(t);
      return {out:'好呀。',searchQuery:'天文台的公开照片',tokens:9,scene:'一颗蓝星'};
    },
    readImages:async()=>[{type:'input_image',image_url:'data:image/png;base64,PRIVATEPIXELS'}],
    search:async()=>{
      retrieved++;
      const txt='照片里可以看到蓝色恒星。';
      return readWebResult({status:'completed',output:[
        {type:'web_search_call',status:'completed',action:{type:'search',sources:[{url}]}},
        {type:'message',content:[{type:'output_text',text:txt,annotations:[{type:'url_citation',url,title}]}]}
      ]});
    },
    readExa:async()=>source(),composeSearch:async()=>speech(),
    publishSources:items=>sources.push(items),send:async(t,s,n)=>sent.push({t,s,n}),
    report:(s,d)=>states.push({s,...d}),...extra
  };
  const boot=()=>{x=createDialogue(settings);x.ready();};
  boot();
  return {boot,saved:()=>saved,calls,sent,sources,states,questions,retrieved:()=>retrieved,
    pause:()=>x.localReady('paused'),resume:()=>x.ready(),
    disconnect:()=>x.disconnect(),tick:()=>x.tick(),clock:ms=>{clock=ms;},
    msg:(content,image=false)=>{
      const messageId='q'+(++id);
      return x.handle({kind:'c2c',content,messageId,author:{id:'owner'},replyTarget:{scope:'c2c',targetId:'owner',msgId:messageId},
        attachments:image?[{content_type:'image/png',url:'https://multimedia.nt.qq.com.cn/file'}]:[]});
    }};
}
test('QQ 暂停释放旧查询，重新搜索同一问题不会复用已取消的请求',async()=>{
  const begin=Promise.withResolvers(),finish=Promise.withResolvers();
  let fallback=0,deep=0;
  const exa=createSearch({deepseekKey:'offline',send:async(_,opts)=>{
    if(++deep===1){begin.resolve(opts.signal);return finish.promise;}
    return Response.json({results:[{url,title,summary:excerpt}]});
  },exa:{available:()=>true,search:async()=>{fallback++;return pages;}}});
  const x=setup({exa});
  const old=x.msg('/搜索 天文台照片');
  const signal=await begin.promise;
  x.pause();
  assert.equal(signal.aborted,true);
  x.resume();
  await x.msg('/搜索 天文台照片');
  assert.equal(deep,2);assert.equal(x.sent.length,1);
  assert.equal(x.sent[0].t.msgId,'q2');
  finish.resolve(Response.json({results:[]}));
  await old;await new Promise(resolve=>setImmediate(resolve));
  assert.equal(fallback,0);assert.equal(exa.usage().used,1);
  assert.equal(x.saved().turns.length,1);
  await x.msg('/搜索 天文台照片');
  assert.equal(deep,2);
});

test('QQ 暂停只撤回自己的等待，通话中相同的搜索仍可回退并读完资料',async()=>{
  const begin=Promise.withResolvers(),finish=Promise.withResolvers(),sharing=Promise.withResolvers();
  let delegate,deep=0,fallback=0;
  const exa=createSearch({deepseekKey:'offline',send:(_,opts)=>{
    deep++;begin.resolve(opts.signal);return finish.promise;
  },exa:{available:()=>true,search:async()=>{fallback++;return pages;}}});
  const start=exa.search;
  let consumers=0;
  exa.search=(...args)=>{if(++consumers===2)sharing.resolve();return start(...args);};
  const x=setup({exa,voiceFactory:opts=>{delegate=opts.delegate;return {};}});
  const old=x.msg('/搜索 天文台的公开照片');
  const signal=await begin.promise;
  const call=delegate({question:'帮我查一下天文台的照片',history:[],alive:()=>true,signal:new AbortController().signal});
  await sharing.promise;
  x.pause();await old;
  assert.equal(signal.aborted,false);
  assert.equal(deep,1);assert.equal(x.sent.length,0);
  finish.resolve(Response.json({results:[]}));
  assert.equal(await call,points[0].fact);
  assert.equal(fallback,1);assert.equal(exa.usage().used,0);
  assert.equal(x.sent.length,0);
});

test('暂停时撤销正在读取的摘要，不再润色或发送',async()=>{
  const begin=Promise.withResolvers(),finish=Promise.withResolvers();
  let composed=0;
  const x=setup({readExa:(...args)=>{begin.resolve(args.at(-1));return finish.promise;},
    composeSearch:async()=>{composed++;return speech();}});
  const old=x.msg('/搜索 天文台照片');
  const signal=await begin.promise;
  x.pause();await old;
  assert.equal(signal.aborted,true);
  finish.resolve(source());
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(composed,0);assert.equal(x.sent.length,0);
});

test('DeepSeek 余额不足且 Exa 不可用时说明回退失败，不将它误报成聊天额度用尽',async()=>{
  const exa=createSearch({deepseekKey:'offline',send:async()=>new Response('private',{status:402}),
    exa:{available:()=>false}});
  const x=setup({exa});
  await x.msg('/搜索 天文台照片');
  assert.match(x.sent.at(-1).s,/DeepSeek 搜索余额不足.*Exa.*\/联网/);
  assert.doesNotMatch(x.sent.at(-1).s,/private|API 额度不足|订阅额度/);
  await x.msg('/联网');
  assert.match(x.sent.at(-1).s,/Exa 也暂时不可用.*分钟后/);
});

test('QQ 选择搜索服务后重连仍生效，清空时丢弃检索缓存并保留当日用量',async()=>{
  let deep=0,free=0;
  const exa=createSearch({deepseekKey:'offline',
    send:async()=>{deep++;return Response.json({results:[{url,title,summary:excerpt}]});},
    exa:{available:()=>true,search:async()=>{free++;return pages;}}});
  const x=setup({exa});
  await x.msg('/搜索 天文台照片');
  assert.equal(x.states.at(-1).searchEngine,'DeepSeek');
  assert.equal(x.sent.at(-1).s,speech().paragraphs[0]);
  await x.msg('/搜索引擎 Exa');x.boot();
  assert.equal(x.saved().exaOnly,true);
  await x.msg('/搜索 天文台照片');
  assert.equal(free,1);assert.equal(deep,1);
  await x.msg('/搜索引擎 DeepSeek');x.boot();
  assert.equal(x.saved().exaOnly,false);
  await x.msg('/搜索 天文台照片');
  assert.equal(deep,1);
  await x.msg('/清空');
  await x.msg('/搜索 天文台照片');
  assert.equal(deep,2);
  await x.msg('/联网 状态');
  assert.match(x.sent.at(-1).s,/DeepSeek.*2\/100/);
  assert.equal(x.retrieved(),0);
});
test('Exa is the trial default. Ordinary answers have no links, asked-for citations reuse the last validated sources',async()=>{
  const x=setup();
  assert.equal(x.saved().searchEngine,'exa');
  await x.msg('天文台最近拍到啥了？');
  assert.deepEqual(x.calls[0].slice(0,1),['天文台的公开照片']);
  assert.equal(x.sent[0].s,'这颗星蓝得真漂亮。');
  assert.deepEqual(x.sources[0],[{url,title}]);
  assert.equal(x.saved().turns[0].assistant,x.sent[0].s);
  assert.equal(x.saved().notes.length,0);
  assert.doesNotMatch(JSON.stringify(x.saved()),/观测站的蓝星图|obs\.example|最新底片|basis|excerpt/);
  const counts=x.states.at(-1);
  assert.equal(counts.exaCalls,1);assert.equal(counts.webCalls,1);assert.equal(counts.calls,4);
  assert.equal(counts.tokens,116);assert.equal(counts.allInput,65);
  assert.doesNotMatch(JSON.stringify(x.states),/蓝星|obs\.example|最新底片/);
  await x.msg('出处呢？');await x.msg('/来源');
  assert.deepEqual(x.sent.slice(1).map(m=>m.s),[url,url]);
  assert.equal(x.calls.length,1);
  assert.equal(x.retrieved(),0);
  assert.equal(x.saved().turns.length,1);
  assert.equal(x.states.at(-1).calls,4);
});
test('Search, explicit reference, image and no-link requests are distinct. Web mode and privacy gates precede Exa',async()=>{
  const x=setup();
  await x.msg('/搜索 天文台最新照片');
  assert.equal(x.sent.at(-1).s,speech().paragraphs[0]);
  await x.msg('/出处 天文台最新照片');
  assert.ok(x.sent.at(-1).s.endsWith(url));
  await x.msg('查一下，别贴链接');
  assert.equal(x.sent.at(-1).s,speech().paragraphs[0]);
  await x.msg('帮我查原文',true);
  assert.ok(x.sent.at(-1).s.endsWith(url));
  assert.doesNotMatch(JSON.stringify(x.calls),/PRIVATEPIXELS|nt\.qq|base64/);
  assert.equal(x.calls.length,4);
  for(const s of ['别联网','/搜索 user@host.example','/搜索 http://127.0.0.1/test','/联网 关','/搜索 公开资料','查一下','/联网 手动','看看这有什么消息']){
    await x.msg(s);
  }
  assert.equal(x.calls.length,4);
  await x.msg('/搜 最新照片');assert.equal(x.calls.length,5);
  assert.equal(x.retrieved(),0);
  assert.equal(wantsCitation('给个原文'),true);
  assert.equal(wantsCitation('来源呢'),true);
  assert.equal(wantsCitation('不要引用，直接说结论'),false);
  assert.equal(wantsCitation('这得是什么年代的消息'),false);
  assert.equal(webPlan({searchEngine:'exa'},'这次不用联网',false).reason,'optout');
});
test('Switching only changes the provider and survives an encrypted vault restart without changing other preferences',async t=>{
  const folder=mkdtempSync(join(tmpdir(),'astra-engine-'));
  t.after(()=>rmSync(folder,{recursive:true,force:true}));
  const vault=openVault(folder,randomBytes(32),'offline','owner');
  vault.save({...initial(at(9)),turns:[{user:'过往',assistant:'答复'}],multiReply:false,enabled:false,webMode:'manual'});
  const x=setup({openStorage:()=>vault});
  assert.equal(vault.load().searchEngine,'exa');
  await x.msg('/搜索引擎 OpenAI');x.boot();
  assert.equal(vault.load().searchEngine,'openai');
  assert.equal(vault.load().webMode,'manual');assert.equal(vault.load().enabled,false);
  assert.equal(vault.load().multiReply,false);assert.equal(vault.load().turns.length,1);
  await x.msg('/搜索 公开照片');
  assert.equal(x.retrieved(),1);assert.equal(x.calls.length,0);
  assert.ok(x.sent.at(-1).s.endsWith(url));
  await x.msg('/搜索引擎 Exa');x.boot();await x.msg('/搜索引擎');
  assert.match(x.sent.at(-1).s,/搜索引擎 · Exa/);
  assert.equal(vault.load().searchEngine,'exa');
  await x.msg('/搜索 公开照片');
  assert.equal(x.retrieved(),1);assert.equal(x.calls.length,1);
  assert.equal(x.sent.at(-1).s,speech().paragraphs[0]);
  for(const file of readdirSync(folder))assert.doesNotMatch(readFileSync(join(folder,file)).toString('utf8'),/searchEngine|公开照片/);
});
test('Exa unavailability, empty results and a failed wording pass never leak excerpts or silently switch to hosted web search',async()=>{
  for(const patch of [
    {exa:{available:()=>false,search:()=>{throw Error('must not call');}}},
    {exa:{available:()=>true,search:async()=>[]}},
    {readExa:async()=>({points:[{...points[0],ref:999}]})},
    {readExa:async()=>{throw Error('internal only');}},
    {composeSearch:async()=>{throw Error('internal only');}}
  ]){
    const x=setup(patch);await x.msg('/搜索 公开照片');
    assert.equal(x.sent.length,1);
    assert.doesNotMatch(x.sent[0].s,/obs\.example|内部|internal only|最新底片/);
    assert.equal(x.retrieved(),0);
    if(patch.composeSearch)assert.equal(x.sent[0].s,points[0].fact);
    else assert.equal(x.saved().turns.length,0);
  }
});
test('Only an intentional proactive website share appends a URL; an incoming owner reply can stop the reader',async()=>{
  const seed={turns:[{user:'喜欢天文台的照片',assistant:'一起看星星。'}]};
  const x=setup({},seed);
  await x.tick();await x.tick();
  assert.equal(x.sent.length,1);
  assert.equal(x.sent[0].s,speech().paragraphs[0]+'\n'+url);
  assert.deepEqual(x.sent[0].t,{scope:'c2c',targetId:'owner'});
  assert.equal(x.calls.length,1);assert.equal(x.calls[0][2],'share');
  assert.equal(x.saved().browsed,1);assert.equal(x.saved().pushed,1);
  assert.equal(x.saved().waiting,true);
  assert.equal(x.retrieved(),0);
  let entered,release,reads=0;
  const started=new Promise(r=>entered=r);
  const y=setup({exa:{available:()=>true,search:async()=>{entered();return new Promise(r=>release=r);}},
    readExa:async()=>{reads++;return source();}},seed);
  const pending=y.tick();await started;await y.msg('/主动 关');release(pages);await pending;
  assert.equal(reads,0);assert.equal(y.saved().pushed,0);
  assert.ok(y.sent.every(m=>m.t.msgId));
});
