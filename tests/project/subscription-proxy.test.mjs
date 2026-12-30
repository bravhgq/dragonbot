import test from 'node:test';
import assert from 'node:assert/strict';
import {defaultServices,normalizeProxy,resolveProxy} from '../../src/subscription/proxy.mjs';

const manual=address=>({mode:'manual',address});
const windows=settings=>({platform:'win32',readSystem:async()=>settings});
function skips(env,...extra){
  const list=env.NO_PROXY.split(',');
  for(const host of ['localhost','127.0.0.1','::1',...extra])assert.ok(list.includes(host),host);
  assert.equal(new Set(list).size,list.length);
}
test('proxy settings default to auto and require an explicit, bounded port',()=>{
  assert.deepEqual(normalizeProxy(),{mode:'auto',address:''});
  for(const mode of ['auto','off'])assert.deepEqual(normalizeProxy({mode,address:'unused'}),{mode,address:''});
  for(const [input,expected] of [
    [' 127.0.0.1:7890 ','http://127.0.0.1:7890'],['HTTP://LocalHost:80','http://localhost:80'],
    ['HTTPS://Proxy-1.Example:443','https://proxy-1.example:443'],['[::1]:1','http://[::1]:1'],
    ['https://[2001:db8::5]:65535','https://[2001:db8::5]:65535']
  ])assert.deepEqual(normalizeProxy(manual(input)),manual(expected));
});
test('bad settings never expose the supplied value, URL or credentials in errors',()=>{
  for(const input of [null,[],{},'manual',{mode:'system'},{mode:'manual'},{mode:'auto',address:42},{mode:'off',extra:1},
    ...['','proxy','proxy:','proxy:0','proxy:65536','proxy:5.5','proxy:-1','http://proxy','http://proxy:80/',
      'proxy:30/../','proxy:80?query','proxy:80#secret','user:private@proxy:80','http://user@localhost:1',
      'socks5://proxy:1080','file://proxy:1','proxy:1;other:2','http://local host:1','localhost:80\n',
      'proxy\t:80','local\\host:80','a%40b:80','-bad:80','a..b:80','a'.repeat(64)+':80','[xyz]:8080',
      '::1:8080','[::1]','[1234:::1]:10','256.1.1.1:80','127.1:80','0x7f000001:80'].map(manual)]){
    assert.throws(()=>normalizeProxy(input),{message:'invalid proxy'});
  }
});
test('automatic mode honors environment settings before Windows and keeps loopback local',async()=>{
  let reads=0;
  for(const key of ['HTTP_PROXY','https_proxy','AlL_PrOxY']){
    const env=Object.freeze({[key]:'http://proxy:9999',no_proxy:'localhost,.internal',PATH:'test'});
    const result=await resolveProxy(undefined,env,{platform:'win32',readSystem:()=>{reads++;}});
    assert.equal(result.source,'env');
    assert.equal(result.env[key.toUpperCase()],env[key]);
    assert.equal(result.env.PATH,'test');
    skips(result.env,'.internal');
    assert.equal(env.no_proxy,'localhost,.internal');
  }
  assert.equal(reads,0);
});
test('off disables fallback and manual settings override old proxies without modifying the parent',async()=>{
  let reads=0;
  const options={platform:'win32',readSystem:()=>{reads++;}};
  const env=Object.freeze({http_proxy:'old',HTTP_PROXY:'older',Https_Proxy:'old',ALL_PROXY:'other',no_proxy:'*,example.test',PATH:'test'});
  assert.deepEqual(await resolveProxy({mode:'off'},env,options),{source:'off',env:{PATH:'test',NO_PROXY:'*'}});
  const result=await resolveProxy(manual('[::1]:10809'),env,options);
  assert.equal(result.source,'manual');
  skips(result.env);
  assert.doesNotMatch(result.env.NO_PROXY,/\*|example\.test/);
  assert.deepEqual(result.env,{PATH:'test',HTTP_PROXY:'http://[::1]:10809',HTTPS_PROXY:'http://[::1]:10809',
    ALL_PROXY:'http://[::1]:10809',NO_PROXY:result.env.NO_PROXY});
  assert.equal(env.ALL_PROXY,'other');
  assert.equal(reads,0);
});
test('Windows fixed proxies are read once for nearby calls, never caching a child environment',async()=>{
  let reads=0;
  const settings={ProxyEnable:1,ProxyServer:'127.0.0.1:7890',
    ProxyOverride:'<local>;localhost;*.lan;10.*;192.168.*.*;nas;127.*;bad*pattern'};
  const options={platform:'win32',readSystem:async()=>{reads++;return settings;}};
  const run=()=>resolveProxy(undefined,{HTTP_PROXY:'',NO_PROXY:'host.test'},options);
  const [a,b]=await Promise.all([run(),run()]);
  assert.equal(a.source,'system');
  assert.equal(a.env.HTTPS_PROXY,'http://127.0.0.1:7890');
  assert.equal(a.env.HTTP_PROXY,a.env.HTTPS_PROXY);
  assert.equal(a.env.ALL_PROXY,a.env.HTTP_PROXY);
  skips(a.env,'host.test','.lan','10.0.0.0/8','192.168.0.0/16','nas');
  assert.doesNotMatch(a.env.NO_PROXY,/[<>*]/);
  a.env.HTTP_PROXY='changed';
  assert.deepEqual(await run(),b);
  assert.equal(reads,1);
});
test('per-scheme Windows proxies do not assign a missing protocol or infer TLS from the destination',async()=>{
  const pick=ProxyServer=>resolveProxy(undefined,{},windows({ProxyEnable:1,ProxyServer}));
  const {env,source}=await pick('http=web:3128; HTTPS = proxy:443;ftp=files:21;socks=other:1080;');
  assert.equal(source,'system');
  assert.equal(env.HTTP_PROXY,'http://web:3128');
  assert.equal(env.HTTPS_PROXY,'http://proxy:443');
  assert.equal(env.ALL_PROXY,undefined);
  const secure=await pick('https=https://proxy:8443');
  assert.equal(secure.env.HTTP_PROXY,undefined);
  assert.equal(secure.env.HTTPS_PROXY,'https://proxy:8443');
});
test('PAC, unsupported proxy types and failed reads have a separate, sanitized status',async()=>{
  for(const options of [windows({AutoConfigURL:'https://private.example/pac'}),
    windows({AutoDetect:true}),windows({ProxyEnable:1,ProxyServer:'socks=localhost:1080'}),
    windows({ProxyEnable:1,ProxyServer:'http=one:80;http=two:80'}),
    windows({ProxyEnable:1,ProxyServer:'http=ok:1;https=user:private@proxy:8080'}),
    {platform:'win32',readSystem:async()=>{throw Error('private');}}]){
    const result=await resolveProxy(undefined,{},options);
    assert.equal(result.source,'unsupported');
    assert.deepEqual(Object.keys(result.env),['NO_PROXY']);
    assert.doesNotMatch(JSON.stringify(result),/private/);
  }
  for(const options of [windows({ProxyEnable:0,ProxyServer:'old:80'}),{platform:'linux'}]){
    const {source,env}=await resolveProxy(undefined,{},options);
    assert.equal(source,'direct');
    skips(env);
  }
});

test('严格订阅代理缺失或禁用时阻止启动，其他服务仍遵循自己的选项',async()=>{
  const strict={mode:'auto',strictSubscription:true},noSystem={platform:'linux'};
  for(const value of ['true',null,1,{}])
    assert.throws(()=>normalizeProxy({...strict,strictSubscription:value}),{message:'invalid proxy'});
  for(const [proxy,env,system,source] of [
    [strict,{},noSystem,'direct'],
    [strict,{HTTPS_PROXY:'socks5://localhost:1080'},noSystem,'env'],
    [strict,{HTTPS_PROXY:'http://private:secret@localhost:7890'},noSystem,'env'],
    [strict,{},windows({AutoConfigURL:true}),'unsupported'],
    [strict,{},windows({ProxyEnable:1,ProxyServer:'http=local:7890'}),'system'],
    [{...strict,mode:'off'},{HTTPS_PROXY:'http://localhost:7890'},noSystem,'off'],
    [{...strict,...manual('localhost:7890'),services:{...defaultServices,subscription:false}},{},noSystem,'off']
  ])assert.deepEqual(await resolveProxy(proxy,env,system,'subscription'),{source,blocked:true});
  const env={all_proxy:'http://localhost:7890',no_proxy:'*'};
  assert.deepEqual(await resolveProxy(strict,env,noSystem,'api'),{source:'env',env:{ALL_PROXY:env.all_proxy,NO_PROXY:'*'}});
  assert.deepEqual(await resolveProxy(strict,env,noSystem,'custom'),{source:'off',env:{NO_PROXY:'*'}});
});

test('严格订阅模式统一 HTTPS、WebSocket 与 HTTP 代理，保留回环，过滤一切远端绕行规则',async()=>{
  const proxy={mode:'auto',strictSubscription:true};
  const env=Object.freeze({no_proxy:'*,.chatgpt.com,.openai.com',PATH:'test'});
  for(const [settings,vars,system,source] of [
    [proxy,{http_proxy:'localhost:7890/'},undefined,'env'],
    [proxy,{HTTPS_PROXY:'http://localhost:7890',ALL_PROXY:'http://localhost:9999'},undefined,'env'],
    [proxy,{},windows({ProxyEnable:1,ProxyServer:'https=localhost:7890',ProxyOverride:'*;*.chatgpt.com'}),'system'],
    [{...proxy,...manual('localhost:7890')},{HTTPS_PROXY:'http://localhost:9999'},undefined,'manual']
  ]){
    const result=await resolveProxy(settings,{...env,...vars},system,'subscription');
    assert.equal(result.source,source);
    assert.equal(result.strict,true);
    assert.equal(result.env.PATH,'test');
    for(const key of ['HTTP_PROXY','HTTPS_PROXY','ALL_PROXY'])assert.equal(result.env[key],'http://localhost:7890');
    skips(result.env);
    assert.doesNotMatch(result.env.NO_PROXY,/\*|chatgpt|openai/);
  }
});
