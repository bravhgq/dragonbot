import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';

const source=readFileSync(new URL('../../web/call/live-timing.js',import.meta.url),'utf8');
function setup(local,selection){
  let t=0,timer,tick,csv;
  const controls=new Map(),node=()=>({children:[],append(child){this.children.push(child);},
    prepend(child){this.children.unshift(child);},setAttribute(){},click(){}});
  function get(id){
    if(!controls.has(id))controls.set(id,node());
    return controls.get(id);
  }
  const mic={},speaker={srcObject:{}};
  const env={window:{AstraLevel:(_,s)=>({audible:()=>s?.on,close(){}})},
    document:{getElementById:get,createElement:node},Blob,
    URL:{createObjectURL(blob){csv=blob;return 'blob:local';}},performance:{now:()=>t},
    setTimeout(fn,ms){timer={fn,at:t+ms};return 1;},clearTimeout(){timer=null;},
    setInterval(fn){tick=fn;return 2;},clearInterval(){tick=null;}};
  runInNewContext(source,env);
  const timing=env.window.AstraTiming;
  assert(!timing.enabled);
  const audio={currentTime:1,state:'running'};
  timing.begin(audio,local,mic,speaker,selection);
  return {timing,rows:get('timingList').children,mic,speaker,audio,get,
    csv(){get('timingSave').onclick();return csv.text();},
    at(time){t=time;tick?.();if(timer?.at<=time){const fn=timer.fn;timer=null;fn();}}};
}
const buffer=(quiet=0)=>({sampleRate:24000,getChannelData(){
  return new Float32Array(2400).fill(.16,quiet*24);
}});
const clip={type:'pcm',end:800,zh:'不该导出',timing:{seq:2,asrMs:115,modelMs:240,viewMs:390,ttsMs:230,hostMs:1020}};

test('only the matched first audible buffer counts, with no repeated chunks or cross-clock timestamps',async()=>{
  const {timing,at,rows,csv,get}=setup(true);
  timing.boundary(1,600,900);timing.boundary(2,600,1400);
  at(2510);timing.arrived(2);
  at(2660);timing.arrived(2);
  for(const m of [{end:-1},{...clip,topic:'aside'},{type:'pcm',id:'stale'}])timing.scheduled(m,1,buffer());
  timing.scheduled(clip,1,buffer(100));assert.equal(rows.length,0);
  timing.scheduled(clip,1.1,buffer(20));timing.scheduled(clip,1.2,buffer());
  at(2779);assert.equal(rows.length,0);
  at(2781);assert.equal(rows.length,1);
  timing.finish();assert(!timing.enabled);assert.equal(get('timingReport').hidden,false);
  const text=await csv();
  assert.match(text,/1,2780,1980,600,115,390,240,45,230,,90,270/);
  assert.doesNotMatch(text,/不该导出|topic|seq|stale/);
});
test('时间分布与主要等待项按全部轮次统计，预合成不重复累加或导出额外数据',async()=>{
  const {timing,at,csv,get}=setup(true);
  for(let seq=1;seq<=10;seq++){
    const end=seq*4000;
    timing.boundary(seq,600,end);at(end+1100+seq*20);timing.arrived(seq);
    const stats={...clip.timing,seq,previewMs:seq===10?'隐私':800,overlapMs:700,ttsMs:100};
    timing.scheduled({...clip,timing:stats},1,buffer());
    if(seq<10)assert.doesNotMatch(get('timingSummary').textContent,/P90/);
  }
  timing.finish();
  assert.match(get('timingSummary').textContent,/中位 1.81 秒.*P90 1.88 秒.*最长的是静音断句/);
  const data=await csv();
  assert.match(data,/预合成首包耗时.*其中与定稿前重叠/);
  assert.match(data,/1,5120,1720,600,115,390,240,175,100,,100,0,800,700/);
  assert.doesNotMatch(data,/隐私|不该导出/);
  assert.match(data.split('\n').at(-1),/,,\s*$/);
});

test('a skipped clip with a silent lead-in is omitted, including on hangup',()=>{
  const {timing,at,rows}=setup(true);
  for(let seq=1;seq<=2;seq++){
    timing.boundary(seq,600,1300*seq);
    at(1300*seq+1200);timing.arrived(seq);
    timing.scheduled({...clip,timing:{...clip.timing,seq}},1,buffer(65));
    if(seq===1)timing.cancel();else timing.finish();
  }
  at(5000);assert.equal(rows.length,0);
});
test('Live estimates a reply once, suppresses greeting and topic, and releases meters at hangup',async()=>{
  const {timing,at,rows,mic,speaker,csv}=setup(false);
  const output=speaker.srcObject;
  output.on=true;at(50);output.on=false;at(100);
  const input=start=>{
    mic.on=true;at(start);at(start+32);timing.transcript();mic.on=false;at(start+64);
  };
  input(200);timing.aside();output.on=true;at(300);
  assert.equal(rows.length,0);output.on=false;at(350);
  input(400);at(600);at(800);output.on=true;at(932);at(964);output.on=false;at(1000);
  assert.equal(rows.length,1);timing.finish();assert.match(await csv(),/1,932,500/);
  input(1200);output.on=true;at(1400);assert.equal(rows.length,1);
});

const stages={collectMs:100,queueMs:10,translateMs:0,ttsMs:275,captionMs:15};
function liveReply({mic,at,timing},start,liveTiming){
  mic.on=true;at(start);at(start+32);timing.transcript();
  mic.on=false;at(start+64);at(start+250);at(start+450);at(start+512);
  const packet={type:'speak',end:900,zh:'私密字幕',liveTiming};
  timing.scheduled(packet,1,buffer(100));
  timing.scheduled(packet,1,buffer(20));
  timing.scheduled(packet,1,buffer());
}
test('中文实时配音只计算首个包的接听端等待，导出不带字幕和日语翻译列',async()=>{
  const {at,mic,timing,rows,csv}=setup(false,'zh');
  mic.on=true;at(100);at(132);timing.transcript();
  mic.on=false;at(200);at(400);at(550);
  const m={type:'pcm',end:100,zh:'隐私',liveTiming:{...stages,captionMs:0}};
  timing.received(m);
  at(580);timing.received(m);timing.scheduled(m,1,buffer(20));at(602);
  timing.finish();
  assert.equal(rows.length,1);
  assert.deepEqual(rows[0].children.slice(1).map(x=>x.textContent),
    ['首字到断句','排队等待','中文配音','收到音频到出声','其他与估算误差']);
  const text=await csv();
  assert.doesNotMatch(text,/隐私|转日语|字幕/);
  assert.equal(text.split('\r\n')[1],'1,600,468,100,10,275,50,33');
});
test('日语配音只统计首个出声片段，按麦克风与实际播放时间计算差额，导出仅保留数值',async()=>{
  const page=setup(false);
  const {timing,at,rows,csv,get}=page;
  liveReply(page,100,{...stages,text:'秘密内容',total:999,otherMs:12345});
  at(631);assert.equal(rows.length,0);
  at(633);assert.equal(rows.length,1);
  assert.equal(rows[0].open,true);
  assert.deepEqual(rows[0].children.slice(1).map(line=>[line.textContent,line.children[0].textContent]),[
    ['首字到断句','100 ms'],['排队等待','10 ms'],['转日语等待','0 ms'],
    ['本地配音','275 ms'],['配音后等字幕','15 ms'],['其他与估算误差','100 ms']]);
  assert.match(get('timingNote').textContent,/首个出声片段.*重叠.*误差/);
  liveReply(page,750,{...stages,translateMs:250});
  at(1290);timing.finish();
  assert.equal(rows.length,2);
  assert.equal(rows[0].children.length,6);
  assert.equal(get('timingBadge').textContent,'回复 0.50 秒');
  const text=await csv();
  assert.deepEqual(text.split('\r\n'),[
    '轮次,接通后开口时间 (ms),回复延迟 (ms),首字到断句 (ms),排队等待 (ms),转日语等待 (ms),本地配音 (ms),配音后等字幕 (ms),其他与估算误差 (ms)',
    '1,632,500,100,10,0,275,15,100','2,1282,500,100,10,250,275,15,']);
});
test('未出声、缺项和非法计时不启用分段导出，保留原有 Live 总延迟',async()=>{
  const page=setup(false);
  const {timing,at,rows,csv,get}=page;
  liveReply(page,100,stages);timing.cancel();at(640);
  assert.equal(rows.length,0);
  let start=800;
  for(const stats of [undefined,{},null,...[-1,NaN,1.5,'=1',Infinity].map(ttsMs=>({...stages,ttsMs}))]){
    liveReply(page,start,stats);at(start+540);
    start+=700;
  }
  timing.finish();
  assert.equal(rows.length,8);
  assert.ok(rows.every(row=>row.children.length===1));
  assert.doesNotMatch(get('timingNote').textContent,/首个出声片段/);
  assert.ok((await csv()).split('\r\n').every(line=>line.split(',').length===3));
});
test('同一通话内无明细的轮次在扩展 CSV 中保留空列，零差额正常显示',async()=>{
  const page=setup(false);
  liveReply(page,100);page.at(640);
  liveReply(page,800,{...stages,collectMs:0,translateMs:200});page.at(1340);
  page.timing.finish();
  assert.deepEqual((await page.csv()).split('\r\n').slice(1),[
    '1,632,500,,,,,,','2,1332,500,0,10,200,275,15,0']);
});
