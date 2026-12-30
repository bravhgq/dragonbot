import {test} from 'node:test';
import assert from 'node:assert/strict';
import {request} from 'node:http';
import {quickStandby} from '../../src/calls/quick-standby.mjs';
import {createCalls} from '../../src/calls/live.mjs';

const host='test-quick-standby.trycloudflare.com',origin='https://'+host;
function local(port,path,headers={},body){
  return new Promise((resolve,reject)=>{
    const req=request({hostname:'127.0.0.1',port,path,agent:false,method:body?'POST':'GET',
      headers:{host,'x-forwarded-proto':'https',origin,'content-type':'application/json',...headers}},res=>{
      let text='';
      res.on('data',d=>text+=d);
      res.on('end',()=>resolve({code:res.statusCode,text}));
    });
    req.on('error',reject);
    req.end(body?JSON.stringify(body):undefined);
  });
}
function fixture(t,extra={}){
  const ready=Promise.withResolvers(),state={paths:[],stops:0,starts:0,now:20000};
  const verify=async(url,path,proof)=>{
    assert.equal(url,origin);
    state.paths.push(path);
    assert.deepEqual(await local(state.port,path),{code:200,text:proof});
    assert.ok((await local(state.port,path,{host:'other.example.com'})).code>=400);
    assert.ok((await local(state.port,path,{'x-forwarded-proto':'http'})).code>=400);
  };
  const standby=quickStandby({report:phase=>{if(phase==='ready')ready.resolve();},
    expose:async opts=>{
      state.starts++;state.port=opts.port;state.exit=opts.onExit;
      return {origin,stop(){state.stops++;}};
    },verify,...extra});
  const calls=createCalls({key:'test',now:()=>state.now,readContext:()=>({}),available:()=>false,avatar:()=>null,artwork:()=>null,
    provider:async()=>({sdp:'answer',close(){}}),
    standby,verify,expose:async()=>{throw Error('unexpected connector');}});
  t.after(()=>{standby.set(false);calls.stop();});
  standby.set(true);
  return {calls,state,standby,ready:ready.promise};
}
test('待机不返回通话页，邀请使用新的校验、一次性口令和相同的本机端口',{timeout:4000},async t=>{
  const {calls,state,ready,standby}=fixture(t);
  await ready;
  assert.deepEqual(await local(state.port,'/'),{code:404,text:''});
  assert.equal((await local(state.port,state.paths[0])).code,404);
  const invite=new URL(await calls.invite());
  assert.equal(invite.origin,origin);
  assert.match(invite.hash,/^#[a-f0-9]{48}$/);
  assert.equal(new Set(state.paths).size,2);
  assert.equal((await local(state.port,state.paths[1])).code,404);
  standby.set(false);
  assert.equal((await local(state.port,invite.pathname)).code,200);
  assert.equal((await local(state.port,'/')).code,404);
  calls.stop();
  assert.equal(state.stops,1);
  await assert.rejects(local(state.port,'/'));
});
test('等待域名时可以挂断，随后离线会撤掉临时监听器',{timeout:4000},async t=>{
  const gate=Promise.withResolvers();
  const {calls,state,standby}=fixture(t,{verify:async(_url,_path,_proof,signal)=>{
    gate.resolve();await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
  }});
  await gate.promise;
  const pending=calls.invite();
  calls.stop();
  await assert.rejects(pending,/cancelled/);
  assert.equal((await local(state.port,'/')).code,404);
  standby.set(false);
  await assert.rejects(local(state.port,'/'));
});
test('连接器意外退出立即失效',{timeout:4000},async t=>{
  const {calls,state,ready}=fixture(t);
  await ready;
  await calls.invite();
  state.exit();
  assert.equal(calls.busy,false);
  await assert.rejects(local(state.port,'/'));
});
test('连续接听沿用线路，每次重新校验。旧页面、口令和控制码不可复用',{timeout:6000},async t=>{
  const {calls,state,ready,standby}=fixture(t);
  await ready;
  const port=state.port;
  const post=(path,data)=>local(port,'/api/'+path,{},data);
  const sdp='v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=fingerprint:sha-256 F1:02\r\na=ice-ufrag:ef65\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n';
  let last;
  for(const digit of ['a','b','c']){
    const url=new URL(await calls.invite());
    const token=url.hash.slice(1),control=digit.repeat(48);
    assert.equal(url.origin,origin);
    assert.match(url.pathname,/^\/call\/[0-9a-f]{16}\/$/);
    assert.equal((await local(port,url.pathname)).code,200);
    if(last){
      assert.notEqual(token,last.token);
      assert.notEqual(url.pathname,last.path);
      assert.equal((await local(port,last.path)).code,404);
      assert.equal((await post('check',{token:last.token})).code,410);
    }
    assert.equal((await post('check',{token})).code,200);
    assert.equal((await post('session',{token,control,sdp,mode:'native'})).code,201);
    assert.equal((await post('check',{token})).code,410);
    if(last)assert.equal((await post('end',{control:last.control})).code,403);
    assert.equal((await post('ping',{control})).code,200);
    standby.set(true);
    assert.equal(state.starts,1);
    calls.stop();
    assert.equal((await local(port,url.pathname)).code,404);
    assert.equal((await post('ping',{control})).code,404);
    assert.equal(state.stops,0);
    state.now+=6500;
    last={token,control,path:url.pathname};
  }
  assert.equal(new Set(state.paths).size,4);
  standby.set(false);
  assert.equal(state.stops,1);
  await assert.rejects(local(port,'/'));
});
test('连接器掉线后重新建立待机，已停用时不重启',{timeout:4000},async t=>{
  const {state,ready,standby}=fixture(t,{retryAfter:10});
  await ready;
  state.exit();
  for(let i=0;i<50&&state.paths.length<2;i++)await new Promise(r=>setTimeout(r,10));
  assert.equal(state.starts,2);
  assert.equal(state.stops,1);
  standby.set(false);
  await new Promise(r=>setTimeout(r,40));
  assert.equal(state.starts,2);
  assert.equal(state.stops,2);
});
test('备用地址先验证，旧通话挂断才移交，新旧地址的通话凭据分离',{timeout:4000},async t=>{
  const {calls,state,ready}=fixture(t,{renewAfter:200});
  await ready;
  const first=state.port;
  const url=new URL(await calls.invite());
  for(let i=0;i<100&&state.paths.length<3;i++)await new Promise(r=>setTimeout(r,10));
  assert.equal(state.starts,2);
  assert.notEqual(first,state.port);
  assert.equal((await local(first,url.pathname)).code,200);
  assert.equal((await local(state.port,url.pathname)).code,404);
  await new Promise(r=>setTimeout(r,30));
  calls.stop();
  assert.equal(state.stops,1);
  await assert.rejects(local(first,'/'));
  state.now+=6000;
  const next=new URL(await calls.invite());
  assert.notEqual(next.hash,url.hash);
  assert.equal((await local(state.port,next.pathname)).code,200);
});
