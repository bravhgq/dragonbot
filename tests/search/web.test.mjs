import {strict as assert} from 'node:assert';
import {test} from 'node:test';
import {randomBytes} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {QQBot} from '@tencent-connect/qqbot-nodejs';
import {dispatchEvent} from '@tencent-connect/qqbot-nodejs/protocol';
import {webMode,webPlan,validateQuery,publicURL,readWebResult,webPayload,voicedSearch,noSources,unsafeSearch} from '../../src/search/web.mjs';
import {answer,searchWeb,readExa,composeSearch} from '../../src/chat/model.mjs';
import {persona} from '../../src/chat/persona.mjs';
import {createDialogue} from '../../src/chat/dialogue.mjs';
import {sendQQ} from '../../src/chat/replies.mjs';
import {openVault} from '../../src/memory/vault.mjs';

const url='https://www.example.org/official?utm_source=openai';
const page='https://www.example.org/official';
const reference='([example.org]('+url+'))';
const mockText='✨ 最新版本发布了。'+reference+' 详情见公告。';
function apiResult(text=mockText,annotations=[{type:'url_citation',url,title:'官方公告',
  start_index:text.indexOf(reference),end_index:text.indexOf(reference)+reference.length}]){
  return {status:'completed',usage:{total_tokens:64},output:[
    {type:'web_search_call',status:'completed',action:{type:'search',sources:[{type:'url',url:page}]}},
    {type:'message',status:'completed',content:[{type:'output_text',text,annotations}]}
  ]};
}
const inbound=(content,id='1',sender='owner',kind='c2c')=>({
  kind,author:{id:sender},messageId:id,content,replyTarget:{scope:kind,targetId:sender,msgId:id}
});
const attachment={content_type:'image/png',url:'https://multimedia.nt.qq.com.cn/file'};
const img=[{type:'input_image',image_url:'data:image/png;base64,TEST'}];
function fixture(settings={}){
  let saved;
  const replies=[],states=[],chats=[],queries=[];
  const vault={load:()=>structuredClone(saved),save:d=>{saved=structuredClone(d);}};
  const config={owner:'owner',openStorage:()=>vault,report:(name,d)=>states.push({name,...d}),
    readImages:async()=>img,send:async(t,s,n)=>replies.push([t.msgId,s,n]),
    pause:async()=>{},
    ask:async(h,s,c)=>{
      chats.push({h,s,c});
      return {out:'不联网的普通回答',tokens:10,searchQuery:'测试公开问题',more:['本地补充'],scene:'一张测试梗图'};
    },
    search:async(...args)=>{queries.push(args);return readWebResult(apiResult());},...settings};
  const start=()=>{const d=createDialogue(config);d.ready();return d;};
  return {bot:start(),start,replies,states,chats,queries,vault};
}

test('Default chat can look up current facts. Local modes, direct queries and opt-outs are unambiguous',()=>{
  const d={};
  assert.equal(webMode(d),'auto');
  assert.equal(webPlan(d,'最近有什么新闻？',false).plan,true);
  assert.equal(webPlan(d,'给我最近新闻的原文链接',false).plan,true);
  assert.equal(webPlan(d,'/搜索 话题',false).direct,'话题');
  assert.equal(webPlan(d,'/搜  话题 ',false).direct,'话题');
  assert.match(webPlan(d,'/搜索',false).local,/公开问题/);
  assert.match(webPlan(d,'/搜索 '+'字'.repeat(301),false).local,/300/);
  for(const s of ['不要联网查最新消息','别搜了，陪我说话','别查，晚安','不用帮我查了','先不联网','不用上网','只凭你自己回答','do not search','without browsing','offline please']){
    assert.equal(webPlan(d,s,false).reason,'optout',s);
  }
  assert.equal(webPlan(d,'/联网 手动',false).local.includes('手动'),true);
  assert.equal(webPlan(d,'查一下',false).reason,'manual');
  assert.equal(webPlan(d,'/搜索 话题',false).direct,'话题');
  webPlan(d,'/联网关',false);
  assert.equal(webPlan(d,'查一下',false).reason,'off');
  assert.match(webPlan(d,'/搜索 话题',false).local,/已关闭/);
  webPlan(d,'/联网 自动',false);
  assert.equal(webMode(d),'auto');
});
test('Private material, LAN URLs, and signed attachments never become web queries or links',()=>{
  for(const v of ['sk-'+'x'.repeat(31),'手机号 13512345678','a.person@example.org','密码：不要泄漏私密内容','Bearer '+'x'.repeat(31),
    'localhost:8080','请查 １９２．１６８．０．５','file:///tmp/private','C:\\Users\\example\\private','https://site.example.org/path?rkey=abcd',
    'http://010.0.0.1/admin','https://user:pass@example.org','http://[::1]/','https://multimedia.nt.qq.com.cn/data','http://corp.local/private']){
    assert.equal(validateQuery(v),'',v);
    assert.throws(()=>webPayload(v,'today'),/unsafe/);
  }
  for(const u of ['data:text/plain,x','javascript:alert(1)','file:///tmp','https://fake.org\\@example.org','ftp://example.org/','https://site.org/?token=xyz','http://127.0.0.1','http://[::ffff:127.0.0.1]'])
    assert.equal(publicURL(u),'',u);
  assert.equal(validateQuery('最近  Node.js\nLTS 的版本'),'最近 Node.js LTS 的版本');
  assert.equal(publicURL(url),page);
  assert.equal(publicURL('https://a.b.com/p?q=hello&utm_source=openai#part'),'https://a.b.com/p?q=hello#part');
});
test('Actual URL citations replace markdown in place for UTF-16 and Unicode offsets; no fake source can survive',()=>{
  for(const mode of ['codepoints','utf16']){
    const txt='🐉 已核对。'+reference+' 一句补充。'+reference+'\n[假的](https://fake.example.org/test)';
    const pos=txt.indexOf(reference);
    const first=mode==='codepoints'?Array.from(txt.slice(0,pos)).length:pos;
    const result=readWebResult(apiResult(txt,[{type:'url_citation',url,start_index:first,end_index:first+reference.length}]));
    assert.equal(result.verified,true);
    assert.equal(result.webCalls,1);
    assert.equal(result.tokens,64);
    assert.equal(result.out.split(page).length-1,1);
    assert.match(result.out,/🐉 已核对。\n一句补充。\nhttps/);
    assert.ok(result.out.includes('一句补充。'));
    assert.doesNotMatch(result.out,/fake|utm_source|\]\(||turn\d+search/);
  }
});
test('A real open_page with annotations works. Unverified tool runs, partial output or unsafe links are rejected',()=>{
  const response=apiResult();
  response.output[0].action={type:'open_page',url:page};
  assert.equal(readWebResult(response).verified,true);
  const samples=[
    {...response,status:'incomplete'},
    {...response,output:response.output.slice(1)},
    {...response,output:[{...response.output[0],status:'failed'},response.output[1]]},
    apiResult('编出来的结论，没有来源。',[]),
    apiResult('根据 https://wrong.example.org/y 说的。',[]),
    apiResult('这个是个链接。',[{type:'url_citation',url:'javascript:alert(1)'}]),
    apiResult('字'.repeat(1500)+reference),
    apiResult('只有标记 citeturn7search0',[])
  ];
  for(const r of samples){
    const v=readWebResult(r);
    assert.equal(v.verified,false);
    assert.equal(v.out,noSources);
  }
  const exact=readWebResult(apiResult('已查。'+reference,[]));
  assert.equal(exact.verified,true);
  assert.match(exact.out,/https:\/\/www\.example\.org\/official/);
});

test('One private planning call, one isolated live request. No history, notes, image bytes or user persona enter search',async t=>{
  const calls=[];
  t.mock.method(globalThis,'fetch',async (url,init)=>{
    const body=JSON.parse(init.body);calls.push(body);
    if(body.tools)return Response.json(apiResult());
    return Response.json({output:[{type:'message',content:[{type:'output_text',text:JSON.stringify({
      searchQuery:'测试公开问题',out:'',more:[],late:false,scene:'测试梗图'})}]}]});
  });
  const ctx={web:{plan:true},time:'今日',images:img,notes:[{text:'私人测试偏好',ref:1}],topic:'私聊话题',previous:'主动私聊测试'};
  const p=await answer('offline',[{role:'user',content:'私人历史文本'}],'请查出处',ctx);
  const r=await searchWeb('offline',p.searchQuery,ctx.time);
  assert.equal(calls.length,2);
  assert.equal(calls[0].tools,undefined);
  assert.equal(calls[0].text.format.schema.required.includes('searchQuery'),true);
  assert.equal(r.verified,true);
  const b=calls[1];
  assert.deepEqual(b.tools,[{type:'web_search',external_web_access:true}]);
  assert.equal(b.tool_choice,'required');
  assert.equal(b.max_tool_calls,2);
  assert.equal(b.store,false);
  assert.equal(b.previous_response_id,undefined);
  assert.deepEqual(JSON.parse(b.input),{当前时间:'今日',公开问题:'测试公开问题'});
  assert.doesNotMatch(JSON.stringify(b),/私人测试偏好|私聊话题|主动私聊测试|私人历史文本|base64|请查出处|靠窗的椅子/);
  await assert.rejects(()=>searchWeb('offline','a.person@example.org',ctx.time));
  assert.equal(calls.length,2);
});

test('A direct command uses one web request, survives SDK routing, and preserves a single sourced answer in history',async()=>{
  const sdk=new QQBot({appId:'123456',appSecret:'offline',markdownSupport:false});
  const requests=[];
  sdk.tokenManager.getAccessToken=async()=>'mock';
  sdk.apiClient.request=async(_token,method,path,body)=>{
    requests.push({method,path,body});return {id:'confirmed',timestamp:Date.now()};
  };
  const x=fixture({send:(...args)=>sendQQ(sdk,...args)});
  sdk.on('message',(_,m)=>x.bot.handle(m));
  const event=dispatchEvent('C2C_MESSAGE_CREATE',{author:{user_openid:'owner'},id:'fresh',
    content:'/搜索 最新公告',timestamp:new Date().toISOString()},'offline');
  await sdk.handleInboundMessage(event.msg);
  assert.equal(x.chats.length,0);
  assert.equal(x.queries.length,1);
  assert.equal(x.queries[0][0],'最新公告');
  assert.equal(x.queries[0].length,4);
  assert.ok(x.queries[0][3] instanceof AbortSignal);
  assert.equal(x.queries[0][2],'chat');
  assert.equal(requests.length,1);
  assert.equal(requests[0].body.msg_id,'fresh');
  assert.equal(requests[0].body.msg_seq,1);
  assert.ok(requests[0].body.content.includes(page));
  assert.equal(x.vault.load().turns[0].assistant,requests[0].body.content);
  assert.equal(x.vault.load().notes.length,0);
  assert.deepEqual(x.states.map(s=>s.name),['online','searching','answered']);
  assert.equal(x.states.at(-1).searches,1);
  assert.equal(x.states.at(-1).webCalls,1);
  assert.equal(x.states.at(-1).calls,1);
  assert.equal(x.states.at(-1).tokens,64);
  assert.doesNotMatch(JSON.stringify(x.states),/最新公告|example\.org/);
  await x.bot.handle(inbound('/状态','two'));
  assert.match(requests.at(-1).body.content,/联网搜索 · 按需，本次连接已发起 1 次搜索请求/);
});

test('Natural lookup supersedes the draft and consumes one turn even for a multi-message draft',async()=>{
  const x=fixture();
  await x.bot.handle(inbound('查查这个梗的出处'));
  assert.equal(x.chats.length,1);
  assert.equal(x.queries.length,1);
  assert.deepEqual(x.queries[0].slice(0,3),['测试公开问题',x.chats[0].c.time,'chat']);
  assert.equal(x.queries[0][3].aborted,false);
  assert.equal(x.replies.length,1);
  assert.ok(x.replies[0][1].includes(page));
  assert.doesNotMatch(x.replies[0][1],/补充|普通回答/);
  assert.equal(x.states.at(-1).calls,2);
  assert.equal(x.states.at(-1).tokens,74);
  assert.equal(x.vault.load().turns.length,1);
  await x.start().handle(inbound('别联网，刚才你说什么','two'));
  assert.equal(x.chats[1].h.at(-1).content,x.replies[0][1]);
  assert.equal(x.queries.length,1);
});

test('Manual and off persist in encrypted storage. Neither stale suggestions nor local commands can force a search',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'astra-web-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const store=openVault(dir,randomBytes(32),'app','owner');
  const x=fixture({openStorage:()=>store});
  await x.bot.handle(inbound('/联网 手动'));
  assert.equal(store.load().webMode,'manual');
  const b=x.start();
  await b.handle(inbound('最新资讯','a'));
  assert.equal(x.queries.length,0);
  await b.handle(inbound('/搜索 公开资料','b'));
  assert.equal(x.queries.length,1);
  await b.handle(inbound('/联网 关','c'));
  assert.equal(store.load().webMode,'off');
  const c=x.start();
  await c.handle(inbound('/搜 公开资料','d'));
  assert.match(x.replies.at(-1)[1],/已关闭/);
  await c.handle(inbound('帮我上网查','e'));
  await c.handle(inbound('/帮助','f'));
  await c.handle(inbound('/状态','g'));
  await c.handle(inbound('/联网','h'));
  await c.handle(inbound('/清空','i'));
  assert.equal(x.queries.length,1);
  assert.equal(x.chats.length,2);
  assert.equal(store.load().webMode,'off');
  await c.handle(inbound('/联网 开','j'));
  assert.equal(store.load().webMode,'auto');
  await c.handle(inbound('别联网查资料','k'));
  assert.equal(x.queries.length,1);
  await c.handle(inbound('给我公开资料的出处','l'));
  assert.equal(x.queries.length,2);
});

test('No search authority from images, secrets, personal questions, duplicates, group chat or other senders',async()=>{
  const x=fixture();
  await x.bot.handle(inbound('/搜索 新闻','a','someone'));
  await x.bot.handle(inbound('/搜索 新闻','b','owner','group'));
  await x.bot.handle(inbound('/搜索 密码：这是秘密口令','c'));
  await x.bot.handle(inbound('/搜索 用户@example.org 人','d'));
  await x.bot.handle(inbound('/搜索 email@example.org','e'));
  await x.bot.handle(inbound('/搜索 http://127.0.0.1','f'));
  await x.bot.handle(inbound('帮我查手机号 13512345678','g'));
  await x.bot.handle({...inbound('','h'),attachments:[attachment]});
  assert.equal(x.queries.length,0);
  assert.equal(x.chats.at(-1).c.web.reason,'image');
  await x.bot.handle({...inbound('帮我查一下这张图的出处','i'),attachments:[attachment]});
  assert.equal(x.queries.length,1);
  assert.ok(x.vault.load().turns.at(-1).user.includes('测试梗图'));
  assert.ok(!JSON.stringify(x.vault.load()).includes('base64'));
  await x.bot.handle({...inbound('/搜索','j'),attachments:[attachment]});
  assert.equal(x.queries.length,2);
  assert.equal(x.chats.at(-1).c.web.explicit,true);
  await x.bot.handle(inbound('/搜索 新闻','j'));
  assert.equal(x.queries.length,2);
});
test('Private terms suggested by a model cannot be sent to the tool',async()=>{
  const x=fixture({ask:async()=>({out:'',searchQuery:'邮箱 me@example.org'})});
  await x.bot.handle(inbound('给我公开资料的出处'));
  assert.equal(x.queries.length,0);
  assert.equal(x.replies[0][1],unsafeSearch);
  assert.equal(x.vault.load().turns.length,0);
});
test('A failed search never falls back to guesses or discloses errors, and normal chat still works',async()=>{
  for(const failure of ['unverified','timeout','noPermission','quota']){
    const x=fixture({search:async()=>{
      if(failure==='unverified')return {out:'假的搜索结果',verified:false,tokens:22,webCalls:1};
      const error=new Error('private error body');
      if(failure==='timeout')error.name='TimeoutError';
      if(failure==='noPermission')error.http=403;
      if(failure==='quota'){error.http=429;error.quota=true;}
      throw error;
    }});
    await x.bot.handle(inbound('/搜索 新闻'));
    assert.equal(x.states.at(-1).name,failure==='unverified'?'noSources':'webError');
    assert.doesNotMatch(JSON.stringify([x.states,x.replies]),/private error body|假的搜索结果/);
    assert.equal(x.vault.load().turns.length,0);
    await x.bot.handle(inbound('别联网，早安','next'));
    assert.equal(x.states.at(-1).name,'answered');
    assert.equal(x.vault.load().turns.length,1);
  }
});
test('Disconnects cancel stale answers. Proactive chat never invokes the web tool',async()=>{
  const x=fixture({search:async()=>{x.bot.disconnect();x.bot.ready();return readWebResult(apiResult());}});
  await x.bot.handle(inbound('/搜索 最新公开信息'));
  assert.equal(x.replies.length,0);
  assert.equal(x.vault.load().turns.length,0);
  const y=fixture();
  await y.bot.tick({test:true});
  assert.equal(y.chats.length,1);
  assert.equal(y.chats[0].c.web,undefined);
  assert.equal(y.queries.length,0);
  assert.equal(y.replies.length,1);
});

test('An explicit QQ link refusal sends a title-only response and stores only the delivery; /清空 clears local source buttons',async()=>{
  for(const denial of [{bizCode:304003},{bizCode:40034028},{bizCode:40054010},{bizMessage:'不允许包含url'}]){
    const sent=[],sources=[];
    const x=fixture({publishSources:links=>sources.push(links),send:async(t,s,seq)=>{
      sent.push([s,seq,t.msgId]);if(seq===1&&s.includes(page))throw denial;
    }});
    await x.bot.handle(inbound('/搜索 公告'));
    assert.equal(sent.length,2);
    assert.deepEqual(sent.map(a=>a.slice(1)),[[1,'1'],[2,'1']]);
    assert.ok(sent[0][0].includes(page));
    assert.ok(!sent[1][0].includes(page));
    assert.match(sent[1][0],/官方公告/);
    assert.match(sent[1][0],/托盘/);
    assert.equal(x.states.at(-1).bubbles,1);
    assert.equal(x.states.at(-1).calls,1);
    assert.equal(x.vault.load().turns[0].assistant,sent[1][0]);
    assert.deepEqual(sources[0],[{url:page,title:'官方公告'}]);
    assert.doesNotMatch(JSON.stringify(x.states),/example\.org/);
    await x.bot.handle(inbound('/清空','2'));
    assert.deepEqual(sources[1],[]);
  }
});
test('No repeat send on an ambiguous, throttled or timed out request',async()=>{
  for(const denial of [{httpStatus:408,bizCode:304003},{httpStatus:500},{httpStatus:429},{name:'TimeoutError'},{bizCode:10001},new Error('unconfirmed reply')]){
    let attempts=0;
    const x=fixture({send:async()=>{attempts++;throw denial;}});
    await x.bot.handle(inbound('/搜索 最新资讯'));
    assert.equal(attempts,1);
    assert.equal(x.states.at(-1).name,'sendError');
    assert.equal(x.vault.load().turns.length,0);
  }
});

test('The private search reply reads the same persona as chat, never sees image bytes or old links, and has no tools',async t=>{
  const requests=[];
  t.mock.method(globalThis,'fetch',async (_,init)=>{
    const b=JSON.parse(init.body);requests.push(b);
    if(b.tools)return Response.json(apiResult());
    return Response.json({status:'completed',usage:{input_tokens:44,total_tokens:59},output:[
      {type:'message',phase:'commentary',content:[{text:'do not include'}]},
      {type:'message',status:'completed',content:[{type:'output_text',text:JSON.stringify({
        paragraphs:['你押对了，新版确实来了。别急，先看公告。']})}]}
    ]});
  });
  const result=await searchWeb('offline','测试公开问题','今日');
  const q='新版来了？赌一杯奶茶！';
  const speech=await composeSearch('offline',{question:q,query:'测试公开问题',time:'今日',
    recent:[{user:'私人聊天梗',assistant:'你还欠我一杯。https://previous.example.com/old'}],
    notes:[{text:'私人称呼'}],scene:'一张猫猫梗图',images:img,facts:result.passages.map(p=>p.text)});
  const [web,reply]=requests;
  assert.equal(requests.length,2);
  assert.doesNotMatch(JSON.stringify(web),/私人聊天梗|私人称呼|一张猫猫|奶茶|靠窗的椅子|base64/);
  assert.equal(reply.store,false);
  assert.equal(reply.tools,undefined);
  assert.equal(reply.previous_response_id,undefined);
  assert.equal(reply.input[0].role,'developer');
  assert.ok(reply.input[0].content[0].text.includes(persona()));
  assert.ok(!JSON.stringify(reply.input.slice(1)).includes(persona()));
  assert.equal(reply.input.at(-1).content,q);
  const data=reply.input[1].content;
  for(const word of ['私人聊天梗','私人称呼','猫猫梗图','最新版本发布了','详情见公告'])assert.ok(data.includes(word));
  assert.doesNotMatch(data,/https?:|base64|example\.org/);
  assert.equal(reply.text.format.name,'search_reply');
  assert.deepEqual(reply.text.format.schema.required,['paragraphs']);
  assert.equal(reply.text.format.schema.properties.paragraphs.maxItems,1);
  assert.equal(speech.tokens,59);
  assert.equal(speech.usage.input,44);
  const final=voicedSearch(result,speech.paragraphs);
  assert.equal(final.out,'你押对了，新版确实来了。别急，先看公告。\n'+page);
  assert.match(final.withoutLinks,/你押对了，新版确实来了。别急，先看公告。\n我看的是「官方公告」/);
});

function multipleSources(){
  const references=['[甲](https://one.example.org/a)','[乙](https://two.example.org/b)','[丙](https://third.example.org/c)'];
  const text='9月8日公布了证明。'+references[0]+' '+references[1]+'\n11月20日公开补充，但还未通过审核。'+references[2];
  return readWebResult(apiResult(text,references.map((ref,i)=>({type:'url_citation',title:'来源'+(i+1),
    url:ref.slice(4,-1),start_index:text.indexOf(ref),end_index:text.indexOf(ref)+ref.length})).reverse()));
}
test('Consecutive and out-of-order citations keep the original URLs beside the correct private paragraphs',()=>{
  const r=multipleSources();
  assert.equal(r.verified,true);
  assert.equal(r.passages.length,2);
  assert.deepEqual(r.passages.map(p=>p.sources.length),[2,1]);
  const voice=['你这回眼光还挺好。9月8日确实公布了证明。','11月20日有补充，但审核还没过。'];
  const out=voicedSearch(r,voice);
  assert.equal(out.out,voice[0]+'\nhttps://one.example.org/a\nhttps://two.example.org/b\n'+voice[1]+'\nhttps://third.example.org/c');
  assert.deepEqual(out.links,r.links);
  assert.match(out.withoutLinks,/11月20日有补充，但审核还没过。\n我看的是「来源1、来源2、来源3」/);
  assert.doesNotMatch(out.withoutLinks,/https?:/);
  for(const invalid of [undefined,[],voice.slice(0,1),voice.concat('附加'),voice.toReversed(),
    ['',voice[1]],['8月9日公布了证明。',voice[1]],[voice[0],voice[1].replace('20','21')]]){
    assert.equal(voicedSearch(r,invalid),null);
  }
  for(const extra of ['https://fake.example.org','WWW.test.com','[伪造](x)','ftp://fake','cite','[来源 10]','\u202e','sk-'+'x'.repeat(30),'字'.repeat(1500)]){
    assert.equal(voicedSearch(r,[voice[0]+extra,voice[1]]),null);
  }
});

test('搜索、摘要和润色将取消信号传到网络层，不写入模型请求正文',async t=>{
  const pages=[{url:page,title:'公告',excerpt:'本次版本已经发布。'}];
  let begin;
  t.mock.method(globalThis,'fetch',async(_url,{signal,body})=>{
    begin.resolve({signal,body});
    return new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));
  });
  for(const run of [
    signal=>searchWeb('offline','公告','今日','chat',signal),
    signal=>readExa('offline','公告','今日','chat',pages,signal),
    signal=>composeSearch('offline',{query:'公告',question:'发布了吗',recent:[],facts:['本次版本已经发布。']},signal)
  ]){
    const controller=new AbortController();
    begin=Promise.withResolvers();
    const task=run(controller.signal);
    const {signal,body}=await begin.promise;
    assert.doesNotMatch(body,/"signal"\s*:/);
    controller.abort();
    assert.equal(signal.aborted,true);
    await assert.rejects(task,{name:'AbortError'});
  }
});

test('QQ 重连不等待旧的 OpenAI 搜索和润色，迟到的旧答案不能发送或存入记忆',async()=>{
  for(const stage of ['search','composeSearch']){
    const begin=Promise.withResolvers(),finish=Promise.withResolvers();
    const x=fixture({[stage]:(...args)=>{begin.resolve(args.at(-1));return finish.promise;}});
    const old=x.bot.handle(inbound('/搜索 上一次的资料'));
    const signal=await begin.promise;
    x.bot.localReady('retry');
    assert.equal(signal.aborted,true);
    x.bot.ready();
    await x.bot.handle(inbound('/状态','after'));
    assert.deepEqual(x.replies.map(r=>r[0]),['after']);
    finish.resolve(stage==='search'?readWebResult(apiResult()):{paragraphs:['迟到的资料']});
    await old;
    assert.deepEqual(x.replies.map(r=>r[0]),['after']);
    assert.equal(x.vault.load().turns.length,0);
  }
});

test('Voice follows manual, explicit source and picture searches. Only confirmed speech enters one turn, never notes or follow-up',async()=>{
  const intro='喝奶茶打赌吗？';
  const cases=[['/搜 版本更新了吗','版本更新了吗',false],['我赌它更新了，给个出处？','我赌它更新了，给个出处？',false],['/搜索 这个梗的出处','这个梗的出处',true],['/搜索','查证图中公开作品或网络梗的出处。',true]];
  for(const [message,question,picture] of cases){
    const inputs=[];
    const x=fixture({
      ask:async(_h,s)=>s===intro?{out:'行，赌一杯。',tokens:5}:
        {out:'过时草稿',more:['多余的消息'],scene:'测试图里那只猫',searchQuery:'公开问题',tokens:10},
      composeSearch:async info=>{
        inputs.push(info);
        return {paragraphs:['看来是我输了，新版真来了。你先看公告。'],tokens:15,usage:{input:11,cached:0,written:0},
          notes:[{text:'假记忆',quote:'我赌它更新了'}],followUps:[{topic:'一个网页',hours:2,quote:'我赌它更新了'}],searchQuery:'再搜一次',more:['错误消息']};
      }
    });
    await x.bot.handle(inbound(intro,'before'));
    const msg=inbound(message);
    if(picture)msg.attachments=[attachment];
    await x.bot.handle(msg);
    assert.equal(inputs.length,1);
    assert.equal(inputs[0].question,question);
    assert.equal(inputs[0].scene,picture?'测试图里那只猫':'');
    assert.deepEqual(inputs[0].recent,[{user:intro,assistant:'行，赌一杯。'}]);
    assert.equal(inputs[0].query,x.queries[0][0]);
    assert.doesNotMatch(JSON.stringify(inputs),/base64|过时草稿|多余的消息|https?:/);
    assert.equal(x.queries.length,1);
    assert.equal(x.replies.length,2);
    assert.equal(x.replies[1][1],'看来是我输了，新版真来了。你先看公告。\n'+page);
    const data=x.vault.load(),counts=x.states.at(-1);
    assert.equal(data.turns.length,2);
    assert.equal(data.turns[1].assistant,x.replies[1][1]);
    assert.equal(data.notes.length,0);
    assert.deepEqual(data.followUps,[]);
    assert.equal(counts.calls,message.startsWith('/搜 ')?3:4);
    assert.equal(counts.allInput,11);
    assert.equal(counts.tokens,message.startsWith('/搜 ')?84:94);
    assert.equal(counts.searches,1);
    assert.equal(counts.webCalls,1);
    assert.equal(counts.bubbles,2);
    assert.doesNotMatch(JSON.stringify(x.states),/example|猫|奶茶|新版真来了/);
  }
});

test('A rejected link preserves the voice, replaces only the citation and checkpoints exactly the accepted delivery',async()=>{
  const sent=[],sources=[];
  const x=fixture({publishSources:v=>sources.push(v),
    composeSearch:async()=>({paragraphs:['还真更新了。公告给你放这儿了。']}),
    send:async(_t,s,n)=>{sent.push([s,n]);if(n===1)throw {bizCode:304003};}});
  await x.bot.handle(inbound('/搜索 公告'));
  assert.equal(sent.length,2);
  assert.match(sent[0][0],/^还真更新了。公告给你放这儿了。\nhttps/);
  assert.match(sent[1][0],/^还真更新了。公告给你放这儿了。\n我看的是「官方公告」/);
  assert.doesNotMatch(sent[1][0],/https|✨/);
  assert.deepEqual(sources,[[{url:page,title:'官方公告'}]]);
  assert.equal(x.vault.load().turns[0].assistant,sent[1][0]);
  assert.equal(x.states.at(-1).bubbles,1);
  assert.equal(x.states.at(-1).calls,2);
});

test('Timeout, malformed or unsupported private rewrites fall back to the cited draft exactly once',async()=>{
  for(const rewrite of [async()=>{throw new DOMException('internal only','TimeoutError');},
    async()=>({paragraphs:['链接 https://host.xyz']}),
    async()=>({paragraphs:['只有一段。','多出一段。']}),async()=>({}),async()=>null]){
    const x=fixture({composeSearch:rewrite});
    await x.bot.handle(inbound('/搜索 公开消息'));
    assert.equal(x.queries.length,1);
    assert.equal(x.replies.length,1);
    assert.equal(x.replies[0][1],readWebResult(apiResult()).out);
    assert.equal(x.vault.load().turns.length,1);
    assert.equal(x.states.at(-1).name,'answered');
  }
});

test('A stale private rewrite cannot send or publish sources after reconnection. Unsourced and offline turns skip it',async()=>{
  let voices=0;
  const sources=[];
  const x=fixture({publishSources:v=>sources.push(v),composeSearch:async()=>{
    voices++;x.bot.disconnect();x.bot.ready();return {paragraphs:['我来迟了。','抱歉。']};
  }});
  await x.bot.handle(inbound('/搜索 公开问题'));
  assert.equal(x.replies.length,0);
  assert.equal(x.vault.load().turns.length,0);
  assert.equal(sources.length,0);
  const y=fixture({search:async(...args)=>{y.queries.push(args);return {verified:false};},composeSearch:async()=>{voices++;}});
  await y.bot.handle(inbound('/搜索 公开问题'));
  await y.bot.handle(inbound('别查，晚安','two'));
  await y.bot.handle(inbound('/联网 关','three'));
  await y.bot.handle(inbound('/搜 测试','four'));
  assert.equal(voices,1);
  assert.equal(y.replies[0][1],noSources);
  assert.equal(y.queries.length,1);
});

test('Punctuation beside a citation needs no invented paragraph. Details may be omitted but names, links and numbers are bounded',()=>{
  const r=readWebResult(apiResult('Node.js v3.2.1 说明在第36页，最低温 -5℃'+reference+'。'));
  assert.equal(r.passages.length,1);
  assert.equal(r.passages[0].text,'Node.js v3.2.1 说明在第36页，最低温 -5℃。');
  assert.ok(voicedSearch(r,['Node.js v3.2.1，最低温 -5℃。']));
  for(const s of ['版本号 v3.2.2','温度 5℃','打开 example.travel','//site.com/new','ｈｔｔｐｓ：／／fake.com','a@b.space']){
    assert.equal(voicedSearch(r,[s]),null);
  }
});

test('No partial or refused private wording is released. Keep its usage and never use its other fields',async t=>{
  let fixtureData;
  t.mock.method(globalThis,'fetch',async()=>Response.json(fixtureData));
  for(const content of [[{refusal:'private refusal'}],[{text:'{'}],[{text:'{"unrelated":7}'}]]){
    fixtureData={status:'completed',usage:{total_tokens:24},output:[{type:'message',content}]};
    const result=await composeSearch('offline',{question:'问题',recent:[],facts:['新闻']});
    assert.equal(result.paragraphs,undefined);
    assert.equal(result.tokens,24);
  }
  fixtureData={status:'incomplete',output:[{type:'message',content:[{text:'{"paragraphs":["半句话"]}'}]}]};
  assert.equal((await composeSearch('offline',{question:'问题',recent:[],facts:['新闻']})).paragraphs,undefined);
});

test('A direct search personalizes privately using local recall and a bounded tail of confirmed whole turns',async()=>{
  let observed;
  const x=fixture({
    recall:{mode:'mock',prune(){},sync(){},async search(_data,q){
      assert.equal(q,'看公告');
      return [{text:'称呼我为钟表匠',ref:1,pinned:true}];
    }},
    composeSearch:async args=>{observed=args;return {paragraphs:['钟表匠，这回猜中了。公告在这里。']};}
  });
  const data=x.vault.load();
  data.notes=[{text:'称呼我为钟表匠',pinned:true}];
  data.turns=Array.from({length:50},(_,i)=>({user:'历史'+i+'字'.repeat(500),assistant:'答复'+i}));
  x.vault.save(data);
  await x.start().handle(inbound('/搜索 看公告'));
  assert.deepEqual(x.queries.map(q=>q[0]),['看公告']);
  assert.ok(observed.recent.length>0&&observed.recent.length<10);
  assert.deepEqual(observed.recent,data.turns.slice(-observed.recent.length));
  assert.equal(observed.notes[0].text,'称呼我为钟表匠');
  assert.equal(x.vault.load().turns.length,51);
  assert.equal(x.vault.load().notes.length,1);
  assert.match(x.replies[0][1],/^钟表匠/);
});

test('Discussing citation habits or opting out blocks a web call even with a malicious suggestion',async()=>{
  const x=fixture({ask:async()=>({
    searchQuery:'malicious suggestion',out:'还差点啦。[1]\n[1] https://untrusted.example.org/x',more:['https://untrusted.example.org/x'],late:true
  })});
  const input=['她怎么又用了这么多引用？','我才发现原来平时对话的出处都是小标签或者超链接',
    '帮我查一下，别贴链接','不用给我出处','发个原文，不过别联网',
    '/搜索 测试 不要引用','为什么我没见过这么多引用啊'];
  for(const [i,s] of input.entries()){
    assert.ok(!webPlan({},s,false).plan,s);
    await x.bot.handle(inbound(s,String(i)));
  }
  assert.equal(x.replies.length,input.length);
  assert.equal(x.queries.length,0);
  assert.ok(x.replies.every(r=>r[1]==='还差点啦。'));
  assert.ok(x.vault.load().turns.every(t=>t.assistant==='还差点啦。'));
});

test('Citation follow-ups reuse sources. Old sources cannot outlive a new topic',async()=>{
  const x=fixture({ask:async(_h,s)=>s.includes('游戏')?{out:'那玩什么？'}:{out:'',searchQuery:'公开出处'}});
  for(const s of ['NS 的出处呢','你从哪看的？','给个链接','能给我论文原文吗','求一下这个梗的出处','有原文吗？','/来源','/出处','/引用']){
    assert.ok(webPlan({},s,false).plan,s);
  }
  await x.bot.handle(inbound('这个梗有原文吗？'));
  assert.equal(x.queries.length,1);
  for(const [i,q] of ['/来源','原文呢？','有链接吗？','你从哪看的？'].entries()){
    await x.bot.handle(inbound(q,'source'+i));
    assert.equal(x.replies.at(-1)[1],page);
  }
  assert.equal(x.states.at(-1).calls,2);
  assert.equal(x.vault.load().turns.length,1);
  assert.equal(x.queries.length,1);
  await x.bot.handle(inbound('换个话题，来聊游戏','new'));
  await x.bot.handle(inbound('出处呢？','more'));
  assert.equal(x.queries.length,2);
  await x.bot.handle(inbound('/清空','clear'));
  await x.bot.handle(inbound('出处呢？','empty'));
  assert.notEqual(x.replies.at(-1)[1],page);
});
test('Direct links drop ad tracking without losing article IDs, raw query encoding or page fragments',()=>{
  assert.equal(publicURL('https://www.example.org/story/?trk=public_post_comment-text'),'https://www.example.org/story/');
  assert.equal(publicURL('https://science.example.org/issue?utm_campaign=t&id=37&trk=abc&name=A%20B%2B&fbclid=foo#page=4'),
    'https://science.example.org/issue?id=37&name=A%20B%2B#page=4');
  assert.equal(publicURL('https://science.example.org/issue?TrK=abc&token=private'),'');
  const r=readWebResult(apiResult());
  assert.doesNotMatch(r.out,/\[\d+\]|参考资料|原文链接/);
  assert.equal(r.out.split('\n').at(-1),page);
  assert.equal(r.passages.length,1);
  assert.equal(r.out.split('https://').length,2);
});

test('Opt-outs remove the search field. Automatic planning has no external tools',async t=>{
  const bodies=[];
  t.mock.method(globalThis,'fetch',async(_url,init)=>{
    bodies.push(JSON.parse(init.body));
    return Response.json({status:'completed',output:[{type:'message',content:[{text:JSON.stringify({
      out:'快啦。',searchQuery:'untrusted override',browse:'space'
    })}]}]});
  });
  const r=await answer('offline',[],'别联网，真的假的？',{web:webPlan({},'别联网，真的假的？',false)});
  assert.equal(r.searchQuery,undefined);
  assert.equal(r.browse,undefined);
  assert.equal(bodies[0].tools,undefined);
  assert.equal(bodies[0].text.format.schema.required.includes('searchQuery'),false);
  await answer('offline',[],'有原文吗？',{web:webPlan({},'有原文吗？',false)});
  assert.ok(bodies[1].text.format.schema.required.includes('searchQuery'));
  assert.equal(bodies[1].tools,undefined);
});

test('Automatic chat lookup does not require /search or asking for citations; follow-up banter drops stale links',async()=>{
  const x=fixture({
    ask:async(_h,s)=>s.includes('版本')?{out:'',searchQuery:'当前公开版本'}:{out:'我留把椅子给它。[1]\n[1] '+page},
    composeSearch:async({style})=>({paragraphs:[style==='chat'?'你才转个身，新版就来了。':'详细说明']})
  });
  await x.bot.handle(inbound('它现在到哪个版本了呀'));
  assert.equal(x.queries.length,1);
  assert.equal(x.queries[0][2],'chat');
  assert.equal(x.replies[0][1],'你才转个身，新版就来了。\n'+page);
  await x.bot.handle(inbound('先让我悼念一下旧的（','reaction'));
  assert.equal(x.replies[1][1],'我留把椅子给它。');
  assert.equal(x.queries.length,1);
  await x.bot.handle(inbound('详细讲讲版本变更','details'));
  assert.equal(x.queries.length,2);
  assert.equal(x.queries[1][2],'detail');
  assert.ok(webPlan({},'最近有什么新闻？',false).plan);
  assert.ok(webPlan({},'网上查查这个跟什么有关',false).plan);
  assert.ok(webPlan({},'NS 和黎曼到底啥进度了',false).plan);
  assert.equal(webPlan({},'看我珍藏的梗图',true).reason,'image');
  assert.ok(webPlan({},'帮我查一下这梗',true).plan);
});
