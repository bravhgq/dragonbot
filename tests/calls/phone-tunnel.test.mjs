import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter,once} from 'node:events';
import {randomBytes} from 'node:crypto';
import {mkdtempSync,readdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {createServer,request} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {PassThrough} from 'node:stream';
import {setImmediate as flush} from 'node:timers/promises';
import {createCalls,hasCallLink,desktopCallPort} from '../../src/calls/live.mjs';
import {openPhoneSettings,phoneControl,phoneOrigin,phonePort,validTunnelToken} from '../../src/calls/phone-tunnel.mjs';
import {connectorOptions,tunnel,probeFixed} from '../../src/calls/live-tunnel.mjs';
import {verifyNgrok,installNgrok,usesNgrok} from '../../src/calls/ngrok.mjs';
import {looksSecret} from '../../src/memory/guards.mjs';

const origin='https://call.example.com',hostname='call.example.com';
const token=Buffer.from(JSON.stringify({a:'test-account',s:randomBytes(32).toString('base64'),
  t:'12345678-1234-1234-1234-123456789abc'})).toString('base64');
const fixed={external:false,origin,port:phonePort,token};
const edit={action:'save',mode:'fixed',hostname,port:phonePort,external:false,token};
const settingsFixture=t=>{
  const folder=mkdtempSync(join(tmpdir(),'astra-phone-test-')),key=randomBytes(32);
  t.after(()=>rmSync(folder,{recursive:true,force:true}));
  const open=app=>openPhoneSettings(folder,key,app??'bot');
  return {folder,open,profile:open()};
};
function local(port,path,body,headers={}){
  return new Promise((resolve,reject)=>{
    const req=request({hostname:'127.0.0.1',port,path,method:body?'POST':'GET',agent:false,
      headers:{host:hostname,'x-forwarded-proto':'https',origin,'content-type':'application/json',...headers}},res=>{
      let data='';
      res.on('data',b=>data+=b.toString());
      res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,data}));
    });
    req.on('error',reject);
    req.end(body?JSON.stringify(body):undefined);
  });
}
async function listen(){
  const server=createServer();
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  return server;
}
async function freePort(){
  const s=await listen(),{port}=s.address();
  await new Promise(resolve=>s.close(resolve));
  return port;
}
const proofAt=port=>async(url,path,proof,signal)=>{
  assert.equal(url,origin);
  assert(!signal.aborted);
  const r=await local(port,path);
  assert.equal(r.status,200);
  assert.equal(r.data,proof);
  assert.match(r.headers['cache-control'],/no-store/);
  assert.equal((await local(port,path,undefined,{host:'another.example.com'})).status>=400,true);
  assert.equal((await local(port,path,undefined,{'x-forwarded-proto':'http'})).status>=400,true);
};

test('phone settings start temporary, persist encrypted apart from chat and retain the old route on a rejected edit',t=>{
  const {folder,open,profile}=settingsFixture(t);
  assert.equal(profile.route(),null);
  assert.deepEqual(profile.menu(),{mode:'quick',hostname:'',port:5201,external:false,hasToken:false});
  assert.deepEqual(readdirSync(folder),[]);
  assert.equal(profile.save({...edit,hostname:' https://CALL.example.com/ '}),'ok');
  assert.deepEqual(open().route(),fixed);
  assert.equal(open('another-bot').route(),null);
  assert(!JSON.stringify(profile.menu()).includes(token));
  const files=readdirSync(folder);
  assert.equal(files.length,1);
  assert.match(files[0],/^phone-tunnel-[a-f0-9]+\.enc$/);
  const path=join(folder,files[0]),data=readFileSync(path);
  assert(!data.includes(hostname)&&!data.includes(token));
  assert.equal(profile.save({...edit,token:'not-a-tunnel-token'}),'token');
  for(const port of [0,80,desktopCallPort,65536,12.8,'5201',null])
    assert.equal(profile.save({...edit,port}),'port');
  assert.equal(profile.save({...edit,hostname:'http://example.com'}),'hostname');
  assert.deepEqual(open().route(),fixed);
  assert.equal(profile.save({action:'save',mode:'quick'}),'ok');
  assert.equal(open().route(),null);assert.equal(profile.menu().hasToken,true);
  assert.equal(profile.save({...edit,token:''}),'ok');
  assert.deepEqual(open().route(),fixed);
  assert.equal(profile.save({...edit,external:true,token:''}),'ok');
  assert.deepEqual(open().route(),{external:true,origin,port:phonePort});
  writeFileSync(path,'damaged');
  assert.throws(()=>open().route());
  assert.equal(profile.menu().mode,'unavailable');
  assert.equal(profile.save(edit),'storage');
  assert.equal(profile.save({action:'clear'}),'ok');
  assert.equal(open().route(),null);assert.equal(profile.menu().hasToken,false);
  assert.equal(profile.save({...edit,token:''}),'token');
  assert.equal(profile.save({...edit,external:true,token:''}),'ok');
});

test('fixed URLs are HTTPS DNS origins, with no browser credentials, private addresses or quick aliases',()=>{
  assert.equal(phoneOrigin('CALL.Example.COM/'),origin);
  for(const bad of ['http://call.example.com','https://me:secret@call.example.com','call.example.com:443',
    '127.0.0.1','test.local','localhost','[::1]','https://10.1.0.2/', 'https://0x7f.0.0.1',
    'demo.trycloudflare.com','trycloudflare.com','cloud.example.com/abc','a.example.com?route',
    'a.example.com#ticket','a.example.com\n','x..example.com','-test.example.com','a'.repeat(64)+'.com'])
    assert.equal(phoneOrigin(bad),'');
  assert(validTunnelToken(token)&&looksSecret(token));
  for(const bad of ['','cloudflared service install '+token,'123',token+'!',Buffer.from('{}').toString('base64')])
    assert(!validTunnelToken(bad));
});

test('新用户可从面板开启临时隧道预热，按伙伴保存，固定隧道和清除立即停用',async t=>{
  const {open,profile}=settingsFixture(t);
  const control=phoneControl({settings:profile,notify:()=>{},busy:()=>false});
  assert.equal(control.standby(),false);
  await control.handle({action:'save',mode:'quick',prewarm:true});
  assert.equal(open().menu().prewarm,true);
  assert.equal(control.standby(),true);
  assert.equal(open('second').standby(),false);
  await control.handle(edit);
  assert.equal(control.standby(),false);
  await control.handle({action:'save',mode:'quick',prewarm:false});
  assert.equal(control.standby(),false);
  assert.equal(open().menu().hasToken,true);
  await control.handle({action:'clear'});
  assert.equal(open().standby(),false);
});

test('面板绑定 ngrok 前先安装并验证，失败保留旧线路，令牌不进入面板状态',async t=>{
  const {folder,open,profile}=settingsFixture(t);
  const events=[],steps=[];
  const secret=randomBytes(32).toString('base64url');
  const fixedOrigin='https://demo123.ngrok-free.app';
  let busy=true,fail=true;
  const ctl=phoneControl({settings:profile,busy:()=>busy,notify:e=>events.push(e),
    install:async(signal,{report})=>{signal.throwIfAborted();steps.push('install');report('downloading');},
    verify:async({token,report})=>{
      steps.push('verify');
      assert.equal(token,secret);
      if(fail)throw Error('route');
      report('verifying');
      return {external:true,origin:fixedOrigin,port:phonePort};
    },probe:async(route,signal)=>{
      signal.throwIfAborted();
      assert.equal(route.ngrokToken,secret);
      return 'verified';
    }});
  await ctl.handle(edit);
  const bind={action:'ngrok',token:secret};
  await ctl.handle(bind);assert.equal(events.at(-1).result,'busy');
  busy=false;
  await ctl.handle({action:'ngrok',token:'ngrok config add-authtoken '+secret});
  assert.equal(events.at(-1).result,'ngrokToken');
  assert.equal(steps.length,0);
  await ctl.handle(bind);
  assert.equal(events.at(-1).result,'route');
  assert.deepEqual(ctl.route(),fixed);
  fail=false;
  await ctl.handle(bind);
  assert.deepEqual(steps,['install','verify','install','verify']);
  assert.equal(events.at(-1).result,'saved');
  assert.equal(events.at(-1).ngrok,true);
  assert.equal(open().route().ngrokToken,secret);
  assert.equal(open('second').route(),null);
  assert(usesNgrok(open().route()));
  assert(!JSON.stringify(events).includes(secret));
  for(const name of readdirSync(folder))assert(!readFileSync(join(folder,name)).includes(secret));
  await ctl.handle({action:'save',mode:'quick'});
  assert.equal(ctl.route(),null);
  await ctl.handle({action:'ngrok',token:''});
  assert.equal(ctl.route().origin,fixedOrigin);
  await ctl.handle({action:'clear'});
  assert.equal(open().savedNgrok(),null);
  await ctl.handle({action:'ngrok',token:''});
  assert.equal(events.at(-1).result,'ngrokToken');
});

test('下载中取消 ngrok 安装不会覆盖当前通话设置',async t=>{
  const {profile}=settingsFixture(t);
  const events=[];
  const ctl=phoneControl({settings:profile,busy:()=>false,notify:e=>events.push(e),
    install:async(signal,{report})=>{
      report('downloading');
      await once(signal,'abort');
      signal.throwIfAborted();
    },verify:()=>assert.fail('已取消')});
  await ctl.handle(edit);
  const work=ctl.handle({action:'ngrok',token:randomBytes(28).toString('base64url')});
  assert.equal(events.at(-1).result,'downloading');
  assert.throws(ctl.route,{code:'testing'});
  await ctl.handle({action:'cancel'});
  await work;
  assert.equal(events.at(-1).result,'cancelled');
  assert.deepEqual(ctl.route(),fixed);
});

test('ngrok 安装拒绝替换包和损坏的已安装文件',async t=>{
  const {folder}=settingsFixture(t);
  const signal=new AbortController().signal;
  const download=async(url,options)=>{
    assert.equal(new URL(url).host,'bin.equinox.io');
    assert.equal(options.redirect,'error');
    return new Response('invalid archive');
  };
  await assert.rejects(installNgrok(signal,{folder,download}),/integrity/);
  assert.deepEqual(readdirSync(folder),[]);
  writeFileSync(join(folder,'ngrok.exe'),'invalid executable');
  await assert.rejects(installNgrok(signal,{folder,download:()=>assert.fail('不可覆盖')}),/integrity/);
});

test('固定域名必须在重新连线后仍然一致，且通过 HTTPS 随机挑战',async t=>{
  const ac=new AbortController(),url='https://test-only-example.ngrok-free.dev';
  let starts=0,stops=0;
  const connect=async opts=>{
    assert.equal(opts.pending,true);
    if(++starts===2)assert.equal(opts.origin,url);
    return {origin:url,stop(){stops++;}};
  };
  try{
    const route=await verifyNgrok({signal:ac.signal,probe:async(fixed,signal,options)=>{
      assert.equal(stops,1);
      return probeFixed(fixed,signal,{...options,verify:async(host,path,proof)=>{
        const r=await local(5201,path,null,{host:new URL(host).host});
        assert.equal(r.status,200);assert.equal(r.data,proof);
      }});
    },connect,pause:0});
    assert.deepEqual(route,{origin:url,port:5201,external:true});
    assert.equal(starts,2);assert.equal(stops,2);
    await assert.rejects(verifyNgrok({signal:ac.signal,pause:0,connect,probe:async()=>'route'}),/route/);
    await assert.rejects(verifyNgrok({signal:ac.signal,pause:0,
      connect:async()=>({origin:'https://unrelated.example.com',stop(){}}),
      probe:()=>assert.fail('拦截未授权域名')}),/domain/);
  }catch(e){if(e.code==='EADDRINUSE')t.skip('该端口已占用');else throw e;}
  finally{ac.abort();}
});

test('quick and named connector commands are separate. Only the named connector receives its credential',async()=>{
  const plain=connectorOptions(phonePort),named=connectorOptions(phonePort,token);
  assert.equal(plain.args.at(-1),'http://127.0.0.1:5201');
  assert(!plain.options.env.TUNNEL_TOKEN);
  assert(!named.args.includes('--url')&&!named.args.includes(token));
  assert.equal(named.args.at(-1),'run');assert.equal(named.options.env.TUNNEL_TOKEN,token);
  assert(!named.options.env.OPENAI_API_KEY&&!named.options.env.ASTRA_QQ_LOCAL);
  const mock=()=>{
    const child=new EventEmitter();
    child.stdin=new PassThrough();child.stdout=new PassThrough();
    return child;
  };
  for(const route of [null,fixed]){
    const child=mock(),controller=new AbortController();
    let launched=0,ended=0;
    const work=tunnel({port:phonePort,signal:controller.signal,fixed:route,onExit:()=>ended++},
      (exe,args,options)=>{
        launched++;
        assert(!JSON.stringify({exe,args,options}).includes(token));
        return child;
      });
    assert.equal(launched,1);
    assert.equal(child.stdin.read()?.toString()??'',route?token+'\n':'');
    const quick='https://local-connector-test.trycloudflare.com';
    child.stdout.write(route?'registered\n':quick+'\n');
    const active=await work;
    assert.equal(active.origin,route?origin:quick);
    if(route){child.emit('exit');assert.equal(ended,1);}
    else{active.stop();child.emit('exit');assert.equal(ended,0);}
    assert(child.stdin.destroyed);
    controller.abort();
  }
  const opts={port:phonePort,signal:new AbortController().signal,fixed:{...fixed,external:true}};
  const external=await tunnel(opts,()=>assert.fail('must not launch a second connector'));
  assert.equal(external.origin,origin);external.stop();
  await assert.rejects(tunnel({...opts,port:5202}),/invalid route/);
});

test('a fixed route verifies the right app before releasing a one-time ticket, binds only its own port and rejects replays',async t=>{
  const port=await freePort(),events=[];
  let selected={...fixed,port},time=100000,issued=0,stops=0,proofPath;
  const offer='v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=fingerprint:sha-256 F1:02\r\na=ice-ufrag:ef65\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n';
  const calls=createCalls({key:'unused',readContext:()=>({}),now:()=>time,
    phoneRoute:()=>selected,available:()=>false,artwork:()=>null,avatar:()=>null,
    expose:async opts=>{
      assert.equal(opts.port,port);assert.equal(opts.fixed.token,token);
      return {origin,stop(){stops++;}};
    },
    onStatus:(phase,url,meta)=>events.push({phase,url,meta}),
    verify:async(...args)=>{
      assert.equal(events.at(-1).phase,'opening');
      assert(!events.at(-1).url);
      proofPath=args[1];
      await proofAt(port)(...args);
    },
    provider:async opts=>{issued++;assert(!JSON.stringify(opts).includes(token));return {sdp:'answer',close(){}};}
  });
  t.after(()=>calls.stop());
  const url=await calls.invite(),u=new URL(url),ticket=u.hash.slice(1);
  assert.equal(u.origin,origin);assert.match(u.pathname,/^\/call\/[a-f0-9]{16}\/$/);
  assert.match(ticket,/^[a-f0-9]{48}$/);assert(hasCallLink(url)&&looksSecret(url));
  assert(!JSON.stringify(events).includes(token));
  assert(events.at(-1).meta.fixed&&!events.at(-1).meta.desktop);
  assert.equal((await local(port,proofPath)).status,404);
  assert.equal((await local(port,'/')).status,404);
  const page=await local(port,u.pathname);
  assert.equal(page.status,200);assert(!page.data.includes(ticket)&&!page.data.includes(token));
  assert.match(page.headers['permissions-policy'],/display-capture=\(\)/);
  const check=(id,headers)=>local(port,'/api/check',{token:id},headers);
  assert.equal((await check(ticket,{origin:'https://wrong.example.com'})).status,403);
  const result=await check(ticket);
  assert.equal(result.status,200);assert(!result.data.includes(token)&&!result.data.includes(hostname));
  selected=null;
  assert.equal(await calls.invite(),url);
  const answer=await local(port,'/api/session',{token:ticket,sdp:offer,control:randomBytes(24).toString('hex')});
  assert.equal(answer.status,201);assert.equal(issued,1);
  assert.equal((await check(ticket)).status,410);
  calls.stop();assert.equal(stops,1);
  await assert.rejects(local(port,u.pathname));
  time+=6000;selected={...fixed,port};
  const second=new URL(await calls.invite());
  assert.equal(second.origin,u.origin);
  assert.notEqual(second.hash,u.hash);assert.notEqual(second.pathname,u.pathname);
  assert.equal((await local(port,u.pathname)).status,404);
  assert.equal((await check(ticket)).status,410);
  assert.equal((await check(second.hash.slice(1))).status,200);
  const next=await local(port,'/api/session',{token:second.hash.slice(1),sdp:offer,control:randomBytes(24).toString('hex')});
  assert.equal(next.status,201);assert.equal(issued,2);
  calls.stop();time+=6000;
  const third=new URL(await calls.invite());
  time+=301000;
  // Expiration closes every socket immediately, including an in-flight check.
  try{assert.equal((await check(third.hash.slice(1))).status,410);}
  catch(e){assert.equal(e.code,'ECONNRESET');}
  assert.equal(events.at(-1).phase,'expired');
  assert.equal(calls.busy,false);assert.equal(stops,3);assert.equal(issued,2);
});
test('bad fixed config, a busy port, connector error or failed proof never releases a fallback link',async t=>{
  const blocked=await listen(),port=await freePort();
  t.after(()=>blocked.close());
  for(const reason of ['settings','occupied','connector','route']){
    const events=[];
    let started=0,stopped=0;
    const calls=createCalls({artwork:()=>null,avatar:()=>null,phoneRoute:()=>{
      if(reason==='settings')throw Error('storage');
      return {...fixed,port:reason==='occupied'?blocked.address().port:port};
    },expose:async opt=>{
      started++;assert(opt.fixed);
      if(reason==='connector')throw Error('startup');
      return {origin,stop(){stopped++;}};
    },verify:async()=>{throw Error('mismatch');},onStatus:(phase,url,meta)=>events.push({phase,url,meta})});
    t.after(()=>calls.stop());
    await assert.rejects(calls.invite(),/phoneSettings|fixedTunnel/);
    assert.equal(calls.busy,false);
    assert.equal(events.at(-1).meta.phoneIssue,reason);
    assert(!events.some(e=>e.url||e.phase==='ready'));
    assert.equal(started,['settings','occupied'].includes(reason)?0:1);
    assert.equal(stopped,reason==='route'?1:0);
  }
});
test('desktop calls never read phone credentials or consult a connector',async t=>{
  const calls=createCalls({desktopPort:0,phoneRoute:()=>assert.fail('desktop route'),
    artwork:()=>null,avatar:()=>null,expose:()=>assert.fail('tunnel')});
  t.after(()=>calls.stop());
  assert.match(await calls.invite({desktop:true}),/^http:\/\/127\.0\.0\.1:\d+\/#/);
});
test('test connection serves only an exact challenge, releases its port on all exits, respects an existing connector',async()=>{
  const port=await freePort(),route={origin,port,external:true};
  for(const expected of ['verified','route','cancelled']){
    const owner=new AbortController();
    let ran=false;
    const result=await probeFixed(route,owner.signal,{verify:async(...args)=>{
      ran=true;
      await proofAt(port)(...args);
      for(const path of ['/','/phone.js','/api/session','/unknown'])assert.equal((await local(port,path)).status,404);
      if(expected==='route')throw Error('wrong route');
      if(expected==='cancelled')owner.abort();
    }});
    assert(ran);assert.equal(result,expected);
    await assert.rejects(local(port,'/'));
  }
  const busy=await listen();
  try{
    assert.equal(await probeFixed({...route,port:busy.address().port},new AbortController().signal),'occupied');
  }finally{busy.close();}
});
test('panel control validates a separate message, never returns the token and cancels a pending test',async t=>{
  const {profile}=settingsFixture(t);
  const events=[];
  let busy=true;
  const ctl=phoneControl({settings:profile,busy:()=>busy,notify:e=>events.push(e),
    probe:async(route,signal,{progress})=>{
      assert.equal(route.token,token);progress();
      await once(signal,'abort');
      return 'cancelled';
    }});
  await ctl.handle({action:'read'});assert.equal(events.at(-1).mode,'quick');
  await ctl.handle(edit);assert.equal(events.at(-1).result,'saved');
  await ctl.handle({action:'test'});assert.equal(events.at(-1).result,'busy');
  busy=false;
  const test=ctl.handle({action:'test'});await flush();
  assert.equal(events.at(-1).result,'verifying');
  assert.throws(ctl.route,{code:'testing'});
  await ctl.handle({action:'clear'});
  await ctl.handle({action:'cancel'});await test;
  assert.equal(events.at(-1).result,'cancelled');
  assert.deepEqual(ctl.route(),fixed);
  assert(!JSON.stringify(events).includes(token));
});
