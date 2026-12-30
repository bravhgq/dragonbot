import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {dataRoot,portableRoot} from '../../src/paths.mjs';
import {saveProxy} from '../../src/subscription/proxy-settings.mjs';
import {checkSubscription,closeSubscriptions,takeSubscription} from '../../src/subscription/codex.mjs';

async function setup(t){
  const old=process.env.LOCALAPPDATA,root=mkdtempSync(join(tmpdir(),'standby-qq-test-'));
  t.after(async()=>{
    await closeSubscriptions();
    if(old===undefined)delete process.env.LOCALAPPDATA;else process.env.LOCALAPPDATA=old;
    rmSync(root,{force:true,recursive:true});
  });
  assert.equal(!!portableRoot,false);
  process.env.LOCALAPPDATA=root;
  assert.equal(dataRoot(),join(root,'AstraQQ'));
  saveProxy({mode:'manual',address:'127.0.0.1:17293'});
  const stat={events:[],kind:'chatgpt',closed:false};
  const result=await checkSubscription({keepReady:true,chatOnly:true,find:async()=>'/fixture',
    launch:()=>{
      const p=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough()});
      p.stdin.on('data',raw=>{
        const m=JSON.parse(raw);
        stat.events.push(m.method);
        if(!m.id)return;
        const result=m.method==='account/read'?{account:{type:stat.kind}}:m.method==='model/list'?{data:[]}:{};
        p.stdout.write(JSON.stringify({id:m.id,result})+'\n');
      });
      p.stdin.on('finish',()=>{stat.closed=true;p.exitCode=0;p.stdout.end();p.emit('close');});
      return p;
    }});
  assert.equal(result.ok,true);
  return stat;
}
test('提前启动不创建线程，取出前再次验证登录，一个进程只供一次使用',async t=>{
  const stat=await setup(t);
  const first=takeSubscription();
  assert.equal(first.prepared,true);
  assert.equal(!!takeSubscription().prepared,false);
  await first.start(AbortSignal.timeout(2000));
  assert.equal(stat.events.filter(e=>e==='account/read').length,2);
  assert.ok(!stat.events.some(e=>/^(thread|turn)\//.test(e)));
  await first.close();
  assert.equal(stat.closed,true);
});
test('退出登录后，预备进程拒绝请求',async t=>{
  const stat=await setup(t);
  stat.kind='apiKey';
  await assert.rejects(takeSubscription().start(AbortSignal.timeout(2000)),{subscription:'login'});
});
test('代理改动后释放预备进程',async t=>{
  const stat=await setup(t);
  saveProxy({mode:'manual',address:'127.0.0.1:17294'});
  assert.equal(!!takeSubscription().prepared,false);
  await closeSubscriptions();
  assert.equal(stat.closed,true);
});
test('地址不变时切换严格策略也会作废预热，取出后变更策略同样阻止发送',async t=>{
  const stat=await setup(t);
  const first=takeSubscription();
  assert.equal(first.prepared,true);
  saveProxy({mode:'manual',address:'127.0.0.1:17293',strictSubscription:true});
  await assert.rejects(first.start(AbortSignal.timeout(2000)),{subscription:'connection',stage:'proxy'});
  assert.equal(stat.events.filter(e=>e==='account/read').length,1);
  assert.ok(!stat.events.some(e=>/^(thread|turn)\//.test(e)));
  await first.close();
  assert.equal(stat.closed,true);
});
