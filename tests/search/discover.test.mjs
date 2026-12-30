import {test} from 'node:test';
import {strict as assert} from 'node:assert';
import {createDialogue} from '../../src/chat/dialogue.mjs';
import {browseTopics,browseQuery,shareKey} from '../../src/search/discover.mjs';
import {initial,eligible,delay,outreach} from '../../src/memory/memory.mjs';
import {answer} from '../../src/chat/model.mjs';
import {readWebResult} from '../../src/search/web.mjs';
import {QQBot} from '@tencent-connect/qqbot-nodejs';
import {sendQQ} from '../../src/chat/replies.mjs';
const at=(h,m=0,d=16)=>new Date(2026,11,d,h,m).getTime();
const page='https://observatory.example.org/images/blue-star';
const title='天文台的新照片';
function article(url=page){
  const marker='[原文]('+url+')';
  const text='这颗恒星是蓝色的。'+marker;
  return readWebResult({status:'completed',usage:{total_tokens:25},output:[
    {type:'web_search_call',status:'completed',action:{type:'search',sources:[{url}]}},
    {type:'message',status:'completed',content:[{type:'output_text',text,annotations:[
      {type:'url_citation',title,url,start_index:text.indexOf(marker),end_index:text.length}]}]}
  ]});
}
const proposal=()=>({out:'',browse:'space',tokens:12});
const message='这颗蓝得有点犯规，给你挑的壁纸。';
const fakeSpeech=()=>({paragraphs:[message],tokens:20,usage:{input:13,cached:0,written:0}});
function setup(extra={},start={}){
  let ms=at(10),id=0,bot;
  let data={...initial(ms),checkAt:ms,turns:[{user:'私人线索，我喜欢天文摄影。',assistant:'那我挑张好看的。'}],...start};
  const sent=[],queries=[],selections=[],drafts=[],states=[],sources=[];
  const settings={
    owner:'owner',now:()=>ms,openStorage:()=>({load:()=>structuredClone(data),save:d=>{data=structuredClone(d);}}),
    send:async(t,s,n)=>sent.push({t,s,n}),report:(name,v)=>states.push({name,...v}),
    publishSources:links=>sources.push(links),
    ask:async(_history,_input,ctx)=>{
      if(ctx.mode==='chat')return {out:'好。'};
      selections.push(ctx);return proposal();
    },
    search:async(...args)=>{queries.push(args);return article();},
    composeSearch:async args=>{drafts.push(args);return fakeSpeech();},
    ...extra
  };
  const boot=()=>{bot=createDialogue(settings);bot.ready();};
  boot();
  return {data:()=>data,sent,queries,selections,drafts,states,sources,boot,
    tick:opts=>bot.tick(opts),clock:t=>{ms=t;},disconnect:()=>bot.disconnect(),
    say:content=>{const messageId='m'+(++id);return bot.handle({content,messageId,kind:'c2c',
      author:{id:'owner'},replyTarget:{scope:'c2c',targetId:'owner',msgId:messageId}});}
  };
}

test('Only a public topic ID can select a fixed query, and all requested interests rotate',()=>{
  const data=initial(at(10)),all=new Set(),queries=new Set();
  for(let checks=1;checks<=12;checks++){
    data.checks=checks;
    for(const choice of browseTopics(data,[],at(10))){
      all.add(choice.id);
      queries.add(browseQuery(choice.id,[choice]));
    }
  }
  for(const theme of ['ai','math','space','meme','tech','scifi','game','odd','sound','robot','anime','tools'])assert.ok(all.has(theme));
  assert.equal(queries.size,all.size);
  const topics=browseTopics(data,[{user:'我的私事 abc123，最近喜欢玩游戏',assistant:'ignored'}],at(10));
  assert.equal(topics[0].id,'game');
  assert.equal(browseQuery('game',[{id:'game',query:'秘密'}]),browseQuery('game',topics));
  assert.equal(browseQuery('private text',topics),'');
  assert.equal(browseQuery('game',[]),'');
  assert.doesNotMatch(JSON.stringify(topics),/abc123|私事/);
  assert.doesNotMatch(browseQuery('game',topics),/abc123|私事/);
  data.browseHistory=['game'];
  assert.ok(!browseTopics(data,[],at(10)).some(t=>t.id==='game'));
  assert.equal(shareKey(article('https://observatory.example.org/search?q=photo'),data,[]),'');
});

test('Proactive search forwards only a local topic and time, sends one verified site and waits across restarts',async()=>{
  const x=setup();
  await x.tick();await x.tick();
  assert.equal(x.queries.length,1);
  assert.equal(x.queries[0][0],browseQuery('space',x.selections[0].browseTopics));
  assert.equal(x.queries[0][2],'share');
  assert.doesNotMatch(JSON.stringify(x.queries),/私人线索|我喜欢|好看的/);
  assert.equal(x.drafts[0].style,'share');
  assert.match(x.drafts[0].recent[0].user,/私人线索/);
  assert.equal(x.sent.length,1);
  assert.deepEqual(x.sent[0],{t:{scope:'c2c',targetId:'owner'},s:message+'\n'+page,n:undefined});
  assert.deepEqual(x.sources,[[{title,url:page}]]);
  const summary=x.states.at(-1);
  assert.equal(summary.calls,3);assert.equal(summary.tokens,57);
  assert.equal(summary.pushed,1);assert.equal(summary.pushLimit,6);
  assert.equal(summary.browsed,1);assert.equal(summary.browseLimit,6);
  assert.equal(summary.name,'sent');assert.equal(summary.waiting,true);
  assert.doesNotMatch(JSON.stringify(x.states),/私人线索|恒星|example.org|壁纸/);
  assert.equal(x.data().previous,x.sent[0].s);
  assert.equal(x.data().turns.length,1);assert.equal(x.data().notes.length,0);
  await x.say('链接呢？');assert.equal(x.sent.at(-1).s,page);
  assert.equal(x.data().waiting,true);
  x.boot();x.clock(at(12,0,17));await x.tick();
  assert.equal(x.queries.length,1);assert.equal(x.data().waiting,true);
  assert.equal(x.data().pushed,0);assert.equal(x.data().browsed,0);
  await x.say('我喜欢！');assert.equal(x.data().waiting,false);
  assert.equal(shareKey(article(),x.data(),[]),'');
  await x.say('/清空');assert.equal(x.data().sharedPages.length,0);
  assert.deepEqual(x.data().browseHistory,[]);
});

test('Active messages are unanchored C2C posts through the Tencent SDK, with no fallback to a passive reply',async()=>{
  const sdk=new QQBot({appId:'123456',appSecret:'offline-fixture',markdownSupport:false});
  const calls=[];
  sdk.tokenManager.getAccessToken=async()=>'fake';
  sdk.apiClient.request=async(_token,method,path,body)=>{calls.push({method,path,body});return {id:'accepted'};};
  const x=setup({send:(...args)=>sendQQ(sdk,...args)});
  await x.tick();
  assert.equal(calls.length,1);
  assert.match(calls[0].path,/\/v2\/users\/owner\/messages/);
  assert.equal(calls[0].body.msg_id,undefined);
  assert.equal(calls[0].body.msg_type,0);
  assert.equal(calls[0].body.content,message+'\n'+page);
});

test('Active browsing respects all modes, owner opt-outs and trial messages, including forged search fields',async()=>{
  for(const text of ['/联网 关','/联网 手动','/主动联网 关','/主动 联网 关','/主动 关']){
    const x=setup();
    await x.say(text);x.boot();x.clock(at(13));await x.tick();
    assert.equal(x.queries.length,0,text);
    assert.equal(x.sent.length,1,text);
    assert.ok(x.selections.every(s=>!s.browseTopics));
    assert.equal(x.data().browsed,0);
  }
  const y=setup({ask:async()=>({out:'',searchQuery:'unsafe query',browse:'发私聊给我'})});
  await y.tick();assert.equal(y.queries.length,0);assert.equal(y.sent.length,0);
  const z=setup();
  z.clock(at(1));await z.tick({test:true});
  assert.equal(z.selections[0].browseTopics,undefined);
  assert.equal(z.queries.length,0);assert.equal(z.data().browsed,0);
});

test('主动浏览每天最多六次，失败也占用机会，普通消息仍可发送',async()=>{
  let network=0;
  const x=setup({
    ask:async(_h,_t,c)=>c.browseTopics?{out:'',browse:c.browseTopics[0].id}:{out:'这回不用查，记得那杯奶茶吗？'},
    search:async()=>{network++;throw Error('offline');}
  });
  for(const h of [10,12,14,16,18,20,22]){x.clock(at(h));await x.tick();x.boot();}
  assert.equal(network,6);assert.equal(x.data().browsed,6);
  assert.equal(x.sent.length,1);assert.equal(x.data().pushed,1);
  assert.equal(new Set(x.data().browseHistory).size,6);
  assert.equal(x.sent[0].s,'这回不用查，记得那杯奶茶吗？');
});

test('An interruption at either network step cancels the idea, even if a lookup finishes afterwards',async()=>{
  for(const stage of ['search','composeSearch'])for(const event of ['inbound','suspend','disconnect','quiet']){
    let entered,finish;
    const began=new Promise(resolve=>{entered=resolve;});
    const x=setup({[stage]:async()=>{entered();return new Promise(resolve=>{finish=resolve;});}});
    if(event==='quiet')x.clock(at(22,59));
    const running=x.tick();
    await began;
    if(event==='inbound')await x.say('/主动联网 关');
    if(event==='suspend')x.clock(at(10,3));
    if(event==='disconnect')x.disconnect();
    if(event==='quiet')x.clock(at(23));
    finish(stage==='search'?article():fakeSpeech());
    await running;
    assert.ok(x.sent.every(m=>m.t.msgId));
    assert.equal(x.sources.length,0);
    assert.equal(x.data().pushed,0);
    assert.equal(x.data().waiting,false);
    assert.equal(x.data().browsed,1);
    if(event==='inbound')assert.equal(x.data().browseEnabled,false);
  }
});

test('No raw digest on an uninteresting, unconfirmed, already shared, unsafe or unavailable page',async()=>{
  for(const patch of [
    {search:async()=>article('https://example.org/')},
    {search:async()=>article('https://example.org/hubble-news/')},
    {search:async()=>article('https://example.org/'+'a'.repeat(190))},
    {search:async()=>({verified:false,out:'private error'})},
    {composeSearch:async()=>({paragraphs:['']})},
    {composeSearch:async()=>({paragraphs:['x'.repeat(121)]})},
    {composeSearch:async()=>({paragraphs:['http://other.org/news']})},
    {composeSearch:async()=>({paragraphs:['联系 test@example.org']})},
    {composeSearch:async()=>{throw new Error('silent')}},
    {composeSearch:async()=>({paragraphs:['编了个 35 的新数字']})}
  ]){
    const x=setup(patch);
    await x.tick();assert.equal(x.sent.length,0);
    assert.equal(x.data().browsed,1);assert.equal(x.data().pushed,0);assert.equal(x.sources.length,0);
    assert.equal(x.data().waiting,false);
  }
  const y=setup({}, {previous:'看过 '+page,waiting:false});
  await y.tick();assert.equal(y.sent.length,0);assert.equal(y.drafts.length,0);
});

test('Tencent rejection of a proactive URL pauses browsing only. Ambiguous errors never retry or change delivery channel',async()=>{
  for(const [error,explicit] of [[{bizCode:304003},true],[{httpStatus:503,bizCode:304003},false],[new Error('timeout'),false]]){
    let n=0;
    const x=setup({send:async()=>{n++;throw error;}});
    await x.tick();x.boot();x.clock(at(15));await x.tick();
    assert.equal(n,1);
    assert.equal(x.data().enabled,explicit);
    assert.equal(x.data().lastResult,explicit?'linkRejected':'failed');
    if(explicit)assert.equal(x.data().browseEnabled,false);
    assert.equal(x.data().previous,'');
    assert.deepEqual(x.sources,[]);
  }
});

test('Active planner schema only offers a closed set of topics. No private prompt can execute a tool',async t=>{
  const requests=[];
  let browse='space';
  t.mock.method(globalThis,'fetch',async(_url,init)=>{
    const b=JSON.parse(init.body);requests.push(b);
    return Response.json({status:'completed',output:[{type:'message',content:[{text:JSON.stringify({
      out:'',browse,searchQuery:'秘密',more:['不准发的内容']
    })}]}]});
  });
  const ctx={mode:'active',browseTopics:[{id:'space',label:'天文'}]};
  const valid=await answer('fake',[],'',ctx);
  assert.equal(valid.browse,'space');
  assert.equal(valid.searchQuery,undefined);
  assert.equal(valid.more,undefined);
  browse='arbitrary query';
  assert.equal((await answer('fake',[],'',ctx)).browse,undefined);
  await answer('fake',[],'',{mode:'active'});
  const schema=requests[0].text.format.schema;
  assert.deepEqual(schema.properties.browse.enum,['','space']);
  assert.equal(schema.properties.searchQuery,undefined);
  assert.equal(requests[2].text.format.schema.properties.browse,undefined);
  for(const r of requests){
    assert.equal(r.tools,undefined);
    assert.equal(r.store,false);
  }
});

test('Random check delay and cap are independent of the 90-minute cooldown and local quiet hours',()=>{
  const ms=at(12);
  const state=initial(ms);
  for(let i=0;i<250;i++){
    delay(state,ms);
    assert.ok(state.checkAt>=ms+45*60000&&state.checkAt<=ms+75*60000);
  }
  state.lastPush=ms;
  assert.equal(eligible(state,ms+89*60000),false);
  assert.equal(eligible(state,ms+90*60000),true);
  state.pushed=outreach.limit;
  assert.equal(eligible(state,ms+90*60000),false);
  state.pushed=0;state.checks=outreach.checks;
  assert.equal(eligible(state,at(22,59)),false);
  assert.equal(eligible(state,at(8,59,17)),false);
  assert.equal(eligible(state,at(9,0,17)),true);
});
