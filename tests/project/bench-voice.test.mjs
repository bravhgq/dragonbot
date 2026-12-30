import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,readdirSync,rmdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {benchVoice} from '../../scripts/bench-voice.mjs';

const script=fileURLToPath(new URL('../../scripts/bench-voice.mjs',import.meta.url));

test('帮助和无效参数不接触引擎，拒绝文件名、自定义样本和未指定语言',async()=>{
  let loaded=0;
  for(const args of [[],['--help'],['--asr'],['--zh','--ja'],['--zh','--zh'],['--help','--ja'],['--zh','secret.wav']]){
    const lines=[];
    const code=await benchVoice(args,{load:()=>loaded++,write:s=>lines.push(s)});
    assert.equal(code,!args.length||args.length===1&&args[0]==='--help'?0:2);
    assert.match(lines.join(''),/--zh.*--ja/s);
    assert.doesNotMatch(lines.join(''),/secret/);
  }
  assert.equal(loaded,0);
});

test('缺少标准组件给出相应安装选项，隔离目录完整清理',t=>{
  const empty=mkdtempSync(join(tmpdir(),'语音自检 空目录-'));
  t.after(()=>rmdirSync(empty));
  for(const [flag,number] of [['--zh','1 或 2'],['--ja','3']]){
    const r=spawnSync(process.execPath,[script,flag],{windowsHide:true,encoding:'utf8',timeout:10000,
      env:{SystemRoot:process.env.SystemRoot,ASTRA_QQ_LOCAL:empty,LOCALAPPDATA:empty,TEMP:empty,TMP:empty,TMPDIR:empty}});
    assert.equal(r.status,1,r.stderr);
    assert.ok(r.stdout.includes('安装环境.cmd')&&r.stdout.includes(number),r.stdout);
    assert.equal(r.stderr,'');
    assert.deepEqual(readdirSync(empty),[]);
  }
});

test('预热中止时通知配音进程关闭并跳过识别',async()=>{
  const stop=new AbortController(),events=[];
  const engines={
    voice(language,signal){
      const ready=new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(Error('cancelled')),{once:true}));
      queueMicrotask(()=>stop.abort());
      return {ready,close:()=>events.push('closed')};
    },
    recognizer(){events.push('asr');}
  };
  const code=await benchVoice(['--zh','--asr'],{signal:stop.signal,load:async()=>engines,write(){}});
  assert.equal(code,130);
  assert.deepEqual(events,['closed']);
});

function sampleWav(){
  const b=Buffer.alloc(44+96000);
  b.write('RIFF');b.writeUInt32LE(b.length-8,4);b.write('WAVEfmt ',8);
  b.writeUInt32LE(16,16);b.writeUInt16LE(1,20);b.writeUInt16LE(1,22);
  b.writeUInt32LE(48000,24);b.writeUInt32LE(96000,28);
  b.writeUInt16LE(2,32);b.writeUInt16LE(16,34);b.write('data',36);b.writeUInt32LE(96000,40);
  b.writeInt16LE(120,44);b.writeInt16LE(240,46);
  return {sound:b.toString('base64'),fmt:'wav',duration:1000};
}

for(const lang of ['zh','ja'])test(lang+' 单独计时冷启动、预热后合成和可选识别，不泄露音频或转写',async()=>{
  let clock=0,input,first,phrase;
  const lines=[],events=[];
  const engines={
    voice(language){
      events.push(language);
      const voice={model:'sample',ready:Promise.resolve().then(()=>clock+=800),close:()=>events.push('close')};
      if(lang==='zh')voice.stream=async(line,tone,signal,push)=>{
        phrase=line;
        const chunk=Buffer.alloc(24000);
        chunk.writeInt16LE(120);chunk.writeInt16LE(240,2);
        clock+=88;push(chunk.toString('base64'));
        clock+=112;push(chunk.toString('base64'));
        return {duration:1000};
      };
      else voice.speak=async line=>{phrase=line;clock+=200;return sampleWav();};
      return voice;
    },
    recognizer(language){
      events.push('asr-'+language);
      return {model:'sample-asr',ready:Promise.resolve().then(()=>clock+=170),close:()=>events.push('done'),
        async recognize(pcm){input=pcm;first=pcm.readInt16LE(0);clock+=34;return 'private transcript';}};
    }
  };
  const code=await benchVoice(['--asr','--'+lang],{load:async()=>engines,write:s=>lines.push(s),now:()=>clock});
  const log=lines.join('\n');
  assert.equal(code,0,log);
  assert.deepEqual(events,[lang,'close','asr-'+lang,'done']);
  assert.match(phrase,lang==='zh'?/天气/:/天気/);
  assert.match(log,/冷启动含预热问候 800 ms/);
  assert.match(log,lang==='zh'?/首包 88 ms/:/无独立首包/);
  assert.match(log,/整句完成 200 ms .*音频时长 1000 ms .*0\.20/);
  assert.match(log,/冷启动 170 ms .*首次识别 34 ms .*已得到文字/);
  assert.doesNotMatch(log,/private transcript|AAAA|RIFF/);
  assert.equal(input.length,32000);
  assert.equal(first,lang==='zh'?180:120);
  assert.ok(input.every(s=>s===0));
});

test('未请求识别时只合成，失败、空转写与中止均释放已启动的组件',async()=>{
  for(const failure of ['none','timeout','missing','empty','cancel','invalid']){
    const stop=new AbortController(),lines=[],closed=[];
    const engines={
      voice:()=>({model:'sample',ready:Promise.resolve(),close:()=>closed.push('tts'),async speak(){
        if(failure==='timeout')throw Object.assign(Error('private path'),{code:'speech_timeout'});
        if(failure==='invalid')return {fmt:'wav',duration:400,sound:'AAAA'};
        return sampleWav();
      }}),
      recognizer:()=>failure==='missing'?null:{model:'asr',ready:Promise.resolve(),close:()=>closed.push('asr'),
        async recognize(){
          if(failure==='cancel'){stop.abort();throw Error('private path');}
          return '';
        }}
    };
    const code=await benchVoice(failure==='none'?['--ja']:['--ja','--asr'],
      {signal:stop.signal,load:async()=>engines,write:s=>lines.push(s)});
    const log=lines.join('\n');
    assert.equal(code,failure==='none'?0:failure==='cancel'?130:1,log);
    assert.match(log,({none:/整句完成/,timeout:/超时/,missing:/SenseVoice/,empty:/未得到文字/,cancel:/已中止/,invalid:/转换.*失败/})[failure]);
    assert.deepEqual(closed,['cancel','empty'].includes(failure)?['tts','asr']:['tts']);
    assert.doesNotMatch(log,/private path|AAAA/);
  }
});
