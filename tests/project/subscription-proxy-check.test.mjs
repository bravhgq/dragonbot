import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn,spawnSync} from 'node:child_process';
import {mkdtempSync,readdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {projectRoot} from '../../src/paths.mjs';
import {CodexSession,classify} from '../../src/subscription/codex.mjs';
import {subscriptionText} from '../../src/subscription/text.mjs';
import {proxyAction} from '../../src/subscription/proxy-check.mjs';
import {readProxy,saveProxy} from '../../src/subscription/proxy-settings.mjs';
import {defaultServices} from '../../src/subscription/proxy.mjs';

const address='http://127.0.0.1:7890';
const manual={mode:'manual',address},auto={mode:'auto',address:''},off={mode:'off',address:''};
function isolate(t){
  const home=mkdtempSync(join(tmpdir(),'dragonbot-proxy-'));
  const keys=Object.keys(process.env).filter(k=>/^(?:(?:https?|all|no)_proxy|localappdata)$/i.test(k));
  const saved=Object.fromEntries(keys.map(k=>[k,process.env[k]]));
  const clear=()=>{for(const name of Object.keys(process.env))if(/^(?:(?:https?|all|no)_proxy|localappdata)$/i.test(name))delete process.env[name];};
  clear();
  process.env.LOCALAPPDATA=home;
  t.after(()=>{clear();Object.assign(process.env,saved);rmSync(home,{recursive:true,force:true,maxRetries:3});});
  return join(home,'AstraQQ');
}

test('the desktop helper saves only a validated manual address and never persists inherited credentials',t=>{
  const root=isolate(t);
  const run=(action,proxy)=>{
    const p=spawnSync(process.execPath,[join(projectRoot,'src','companion-tools.mjs')],{
      windowsHide:true,encoding:'utf8',timeout:10000,input:JSON.stringify({action,proxy})+'\n',
      env:{...process.env,HTTPS_PROXY:'http://private:do-not-print@localhost:8811'}});
    assert.equal(p.status,0,p.stderr);
    assert.doesNotMatch(p.stdout+p.stderr,/private|do-not-print/);
    return JSON.parse(p.stdout);
  };
  assert.deepEqual(run('proxyRead'),{ok:true,source:'env',proxy:auto});
  assert.deepEqual(run('proxySave',{mode:'manual',address:'127.0.0.1:7890'}),{ok:true,source:'manual',proxy:manual});
  assert.deepEqual(run('proxyRead').proxy,manual);
  assert.deepEqual(run('proxySave',{mode:'manual',address:'private:do-not-print@host:1234'}),{ok:false,reason:'invalid'});
  assert.deepEqual(readProxy(root),manual);
  assert.deepEqual(run('proxySave',{mode:'off',address}),{ok:true,source:'off',proxy:off});
  assert.deepEqual(run('proxySave',auto),{ok:true,source:'env',proxy:auto});
  assert.deepEqual(readdirSync(root),['subscription-proxy.json']);
  const file=join(root,'subscription-proxy.json');
  assert.deepEqual(JSON.parse(readFileSync(file)),auto);
  writeFileSync(file,'{broken');
  assert.deepEqual(run('proxyRead'),{ok:false,reason:'storage'});
  assert.deepEqual(run('proxySave',off).proxy,off);
});

// A real stdio child mirroring the Codex protocol. No Codex installation,
// service, proxy listener, login or outbound socket is used. A cached login
// succeeds even when the text turn cannot reach the simulated service.
function cli(t){
  const calls=[];
  const child=[
    "const lines=require('node:readline').createInterface({input:process.stdin});",
    "const send=o=>console.log(JSON.stringify(o));",
    "const connected=process.env.HTTPS_PROXY==="+JSON.stringify(address)+";",
    "lines.on('line',line=>{",
    " const {method,params,id}=JSON.parse(line); if(!id)return;",
    " if(method==='account/read')return send({id,result:{account:{type:'chatgpt'}}});",
    " if(method==='thread/start')return send({id,result:{thread:{ephemeral:true,id:'one'},sandbox:{type:'readOnly'}}});",
    " if(method!=='turn/start')return send({id,result:{}});",
    " const input=JSON.parse(params.input[0].text);",
    " if(input.length!==1||input[0].text!=='请只回复 OK')return send({id,error:{message:'invalid request'}});",
    " if(!connected)return send({id,error:{message:'request timed out at private.invalid'}});",
    " send({id,result:{}});",
    " send({method:'turn/completed',params:{threadId:'one',turn:{status:'completed',items:[{type:'agentMessage',text:'private reply'}]}}});",
    "});"
  ].join('\n');
  const options={find:async()=>process.execPath,launch:(exe,args,opts)=>{
    calls.push({args,env:opts.env,cwd:opts.cwd});
    return spawn(exe,['-e',child],opts);
  }};
  t.after(()=>{for(const {cwd} of calls)assert.throws(()=>readdirSync(cwd),{code:'ENOENT'});});
  return {calls,options};
}

test('issue #3: a logged-in turn times out on direct transport and succeeds through the detected or manual route',async t=>{
  const root=isolate(t);
  const {calls,options}=cli(t);
  const system={platform:'win32',readSystem:async()=>({ProxyEnable:1,ProxyServer:'127.0.0.1:7890'})};
  const action=(action,proxy)=>proxyAction({action,proxy},{root,system,...options});
  assert.equal((await action('proxyRead')).source,'system');
  assert.equal((await action('proxySave',off)).source,'off');
  assert.equal(calls.length,0);
  assert.deepEqual(await action('proxyTest',off),{ok:false,source:'off',reason:'timeout'});
  for(const [proxy,source] of [[auto,'system'],[manual,'manual']]){
    const answer=await action('proxyTest',proxy);
    assert.deepEqual(answer,{ok:true,source,proxy,ms:answer.ms});
    assert.ok(Number.isFinite(answer.ms)&&answer.ms>=0);
    assert.deepEqual(readProxy(root),off);
    const {env,args}=calls.at(-1);
    assert.equal(env.HTTPS_PROXY,address);
    assert.match(env.NO_PROXY,/127\.0\.0\.1/);
    assert.ok(!args.join(' ').includes('7890'));
  }
  assert.deepEqual(await action('proxyTest',{mode:'manual',address:'abc'}),{ok:false,reason:'invalid'});
  assert.equal(calls.length,3);
  assert.equal(process.env.HTTPS_PROXY,undefined);
});

test('already-running companion bridges pick up changes on each new Codex child without changing their parent',async t=>{
  const root=isolate(t);
  const {calls,options}=cli(t);
  process.env.HTTPS_PROXY='http://127.0.0.1:9999';
  process.env.ALL_PROXY='http://127.0.0.1:9998';
  const turn=()=>subscriptionText({input:'请只回复 OK'},{timeout:5000,client:new CodexSession(options)});
  saveProxy(manual,root);
  await turn();
  assert.equal(calls[0].env.HTTPS_PROXY,address);
  assert.equal(process.env.HTTPS_PROXY,'http://127.0.0.1:9999');
  saveProxy(off,root);
  await assert.rejects(turn(),{subscription:'timeout'});
  const {env,args}=calls.at(-1);
  assert.ok(!Object.keys(env).some(k=>/^(?:https?|all)_proxy$/i.test(k)));
  assert.ok(args.includes('features.respect_system_proxy=false'));
  assert.ok(args.includes('features.system_proxy_fallback=false'));
  saveProxy(auto,root);
  await assert.rejects(turn(),{subscription:'timeout'});
  assert.equal(calls.at(-1).env.HTTPS_PROXY,process.env.HTTPS_PROXY);
  assert.equal(classify(new Error('ETIMEDOUT')).subscription,'timeout');
  assert.equal(classify(new Error('connection refused')).subscription,'connection');
});

test('service checkboxes survive a restart and disabling only Codex removes all inherited proxy choices',async t=>{
  const root=isolate(t);
  process.env.HTTPS_PROXY=address;
  const {calls,options}=cli(t);
  const proxy={...manual,services:{...defaultServices,subscription:false,deepseek:true}};
  assert.equal((await proxyAction({action:'proxySave',proxy},{root})).ok,true);
  assert.deepEqual(readProxy(root),proxy);
  await assert.rejects(subscriptionText({input:'请只回复 OK'},{timeout:5000,client:new CodexSession(options)}),
    {subscription:'timeout'});
  assert.equal(calls[0].env.HTTPS_PROXY,undefined);
  assert.equal(calls[0].env.NO_PROXY,'*');
  assert.ok(calls[0].args.includes('features.system_proxy_fallback=false'));
  assert.deepEqual(await proxyAction({action:'proxyTest',proxy,target:'subscription'},{root,...options}),
    {ok:false,source:'off',reason:'timeout'});
  for(const services of [null,[],{},'api',{...defaultServices,api:1},{...defaultServices,extra:true}]){
    assert.deepEqual(await proxyAction({action:'proxySave',proxy:{...auto,services}},{root}),{ok:false,reason:'invalid'});
  }
  assert.deepEqual(readProxy(root),proxy);
});

test('the API test is anonymous, uses only the draft and never sends a subscription turn',async t=>{
  const root=isolate(t);
  saveProxy(off,root);
  const {calls,options}=cli(t);
  let status=401,checks=0;
  t.mock.method(globalThis,'fetch',async(url,opts)=>{
    checks++;
    assert.equal(url,'https://api.openai.com/v1/models');
    assert.equal(opts.method,'GET');
    assert.equal(opts.headers,undefined);
    assert.equal(opts.body,undefined);
    assert.equal(opts.redirect,'error');
    assert.ok(opts.signal&&opts.dispatcher);
    if(!status)throw Object.assign(Error('private endpoint'),{cause:{code:'UND_ERR_CONNECT_TIMEOUT'}});
    return new Response('private response',{status});
  });
  const check=(proxy=manual,target='api')=>proxyAction({action:'proxyTest',target,proxy},{root,...options});
  const value=await check();
  assert.ok(value.ok&&value.source==='manual'&&value.ms>=0);
  assert.equal((await check({...manual,services:{...defaultServices,api:false}})).source,'off');
  for(const [code,reason] of [[403,'access'],[429,'limit'],[503,'service'],[504,'timeout'],[0,'timeout']]){
    status=code;
    assert.deepEqual(await check(),{ok:false,source:'manual',reason});
  }
  assert.deepEqual(await check(manual,'invalid'),{ok:false,reason:'invalid'});
  assert.equal(checks,7);
  assert.equal(calls.length,0);
  assert.deepEqual(readProxy(root),off);
});

test('严格策略在旧面板保存后仍然有效，代理无效时检测和正式订阅均不启动 CLI',async t=>{
  const root=isolate(t),{calls,options}=cli(t);
  const run=(action,proxy)=>proxyAction({action,proxy},{root,system:{platform:'linux'},...options});
  await run('proxySave',{...manual,strictSubscription:true});
  for(const proxy of [off,auto,{...manual,services:{...defaultServices,subscription:false}}]){
    await run('proxySave',proxy);
    assert.equal(readProxy(root).strictSubscription,true);
    assert.equal((await run('proxyTest',proxy)).reason,'proxy');
  }
  const task=()=>subscriptionText({input:'请只回复 OK'},{client:new CodexSession(options)});
  await assert.rejects(task(),{subscription:'connection',stage:'proxy',attempts:1});
  assert.equal(calls.length,0);
  process.env.HTTPS_PROXY=address;
  process.env.NO_PROXY='*';
  const timeout=AbortSignal.timeout;
  const timers=[];
  t.mock.method(AbortSignal,'timeout',ms=>{timers.push(ms);return timeout(ms);});
  assert.equal((await run('proxyTest',auto)).ok,true);
  assert.deepEqual(timers,[40000]);
  assert.equal(calls.length,1);
  const {args,env}=calls[0];
  for(const key of ['HTTP_PROXY','HTTPS_PROXY','ALL_PROXY'])assert.equal(env[key],address);
  assert.doesNotMatch(env.NO_PROXY,/\*/);
  assert.equal(process.env.NO_PROXY,'*');
  for(const key of ['features.respect_system_proxy','features.system_proxy_fallback','features.remote_plugin',
    'skills.bundled.enabled','skills.include_instructions'])assert.ok(args.includes(key+'=false'));
  assert.equal(readProxy(root).services.subscription,false);
});

const chat={input:'你好',text:{format:{name:'chat_reply',schema:{type:'object'}}}};
const refused={message:'ECONNREFUSED private.example',codexErrorInfo:{responseStreamConnectionFailed:{httpStatusCode:null}}};

// 模拟 CLI 的事件顺序。记录是否完整释放旧会话，且不读取用户的真实登录和代理配置。
function offline(t,run){
  const order=[],route={strict:true,source:'manual'},signals=[];
  let count=0;
  t.mock.method(CodexSession.prototype,'start',async function(signal){
    signals.push(signal);
    order.push('start');
    if(++count===1)this.proxyRoute=route;
    else assert.equal(this.proxyRoute,route);
    await run(this,'start',count);
  });
  t.mock.method(CodexSession.prototype,'thread',async function(){
    this.threadId='t';
    order.push('thread');
    await run(this,'thread',count);
  });
  t.mock.method(CodexSession.prototype,'rpc',async function(method,params){
    order.push(method);
    if(method==='turn/interrupt'){assert.deepEqual(params,{threadId:'t',turnId:'one'});return {};}
    return await run(this,method,count);
  });
  t.mock.method(CodexSession.prototype,'close',async function(){
    assert.equal(this.listenerCount('notice'),0);
    assert.equal(this.listenerCount('lost'),0);
    order.push('close');
    await run(this,'close',count);
  });
  return {order,signals};
}

test('纯文字的建连失败只重试一次，先中断并释放旧会话，复用原始代理和截止时间',async t=>{
  const {order,signals}=offline(t,(client,method,attempt)=>{
    if(method!=='turn/start')return;
    client.emit('notice','turn/started',{turn:{id:'one'}});
    if(attempt===1)client.emit('notice','error',{error:refused,willRetry:false});
    else client.emit('notice','turn/completed',{turn:{status:'completed',items:[{type:'agentMessage',text:'{"out":"你好"}'}]}});
  });
  const result=await subscriptionText(chat);
  assert.equal(result.output[0].content[0].text,'{"out":"你好"}');
  assert.equal(signals[0],signals[1]);
  assert.deepEqual(order,['start','thread','turn/start','turn/interrupt','close','start','thread','turn/start','close']);
});

test('端口和耗时中的数字不改变建连错误分类，收到 HTTP 状态后不能重发',async t=>{
  for(const [message,reason,tries] of [
    ['connect timeout 127.0.0.1:14010','timeout',2],
    ['connect timeout 127.0.0.1:14290','timeout',2],
    ['ECONNREFUSED 127.0.0.1:403','connection',2],
    ['connect timeout after 429 ms','timeout',2],
    ['401 ms connect timeout','timeout',2],
    ['HTTP/1.1 401 Unauthorized','login',1],
    ['unexpected status 429','quota',1],
    ['status code:403','unsupported',1],
    ['HTTP 504 connect timeout','timeout',1],
    ['HTTP 500 connect timeout','timeout',1]
  ]){
    const {order}=offline(t,(client,method)=>{
      if(method!=='turn/start')return;
      client.emit('notice','turn/started',{turn:{id:'one'}});
      client.emit('notice','error',{error:{...refused,message},willRetry:false});
    });
    await assert.rejects(subscriptionText(chat),{subscription:reason,attempts:tries});
    assert.equal(order.filter(v=>v==='turn/start').length,tries);
    t.mock.restoreAll();
  }
  assert.equal(classify({httpStatusCode:401,message:'HTTP 429'}).subscription,'login');
  assert.equal(classify('Unexpected server response: 403').subscription,'unsupported');
});

test('建线程失败最多重连一次，取消或无剩余时限时不会重连',async t=>{
  for(const mode of ['twice','cancel','budget','aux']){
    const ctrl=new AbortController();
    const {order}=offline(t,(_client,method)=>{
      if(method==='thread')throw Error('request timed out at private.example');
      if(mode==='cancel'&&method==='close')ctrl.abort();
    });
    const options={timeout:mode==='budget'?4000:85000,signal:ctrl.signal};
    const task=subscriptionText(mode==='aux'?{input:'检测'}:chat,options);
    if(mode==='cancel')await assert.rejects(task,{name:'AbortError'});
    else await assert.rejects(task,{subscription:'timeout',stage:'thread',attempts:mode==='twice'?2:1});
    const once=['start','thread','close'];
    assert.deepEqual(order,mode==='twice'?[...once,...once]:once);
    t.mock.restoreAll();
  }
});

test('已提交后出现流中断、进度、CLI 内部重试、限流或结果未知均不得重发',async t=>{
  for(const [kind,expected] of [['lost','connection'],['delta','connection'],['usage','connection'],['retry','connection'],
    ['stream','connection'],['quota','quota'],['gateway','timeout'],['login','login'],['uncertain','timeout']]){
    const {order}=offline(t,(client,method)=>{
      if(method!=='turn/start')return;
      if(kind==='uncertain')throw Error('ETIMEDOUT private.example');
      client.emit('notice','turn/started',{turn:{id:'one'}});
      if(kind==='lost')return client.emit('lost');
      if(kind==='delta')client.emit('notice','item/agentMessage/delta',{delta:'半句'});
      if(kind==='usage')client.emit('notice','thread/tokenUsage/updated',{tokenUsage:{last:{totalTokens:1}}});
      if(kind==='retry')client.emit('notice','error',{error:refused,willRetry:true});
      const status={quota:429,gateway:504,login:401}[kind];
      const error=status?{codexErrorInfo:{httpConnectionFailed:{httpStatusCode:status}}}:
        kind==='stream'?{...refused,codexErrorInfo:{responseStreamDisconnected:{httpStatusCode:null}}}:refused;
      client.emit('notice','turn/completed',{turn:{status:'failed',error}});
    });
    await assert.rejects(subscriptionText(chat),e=>{
      assert.equal(e.subscription,expected);
      assert.equal(e.attempts,1);
      assert.equal(e.stage,kind==='uncertain'?'submit':'reply');
      assert.equal(!!e.progress,['delta','usage'].includes(kind));
      assert.doesNotMatch(e.message+JSON.stringify(e),/private|半句/);
      return true;
    });
    assert.deepEqual(order,['start','thread','turn/start','close']);
    t.mock.restoreAll();
  }
});

test('只有 turn/start 响应也能在超时时精确中断，未收到 turn/started 不会导致重发',async t=>{
  const controller=new AbortController();
  t.mock.method(AbortSignal,'timeout',()=>controller.signal);
  const {order}=offline(t,(_client,method)=>{
    if(method!=='turn/start')return;
    setImmediate(()=>controller.abort(new DOMException('timeout','TimeoutError')));
    return {turn:{id:'one'}};
  });
  await assert.rejects(subscriptionText(chat),{subscription:'timeout',stage:'reply',attempts:1});
  assert.deepEqual(order,['start','thread','turn/start','turn/interrupt','close']);
});
