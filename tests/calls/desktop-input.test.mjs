import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';

const client=readFileSync(new URL('../../web/call/live-client.js',import.meta.url),'utf8');
const inputCode=client.slice(client.indexOf('const isFreeClip='),client.indexOf('function sessionFailure('));
const virtual={kind:'audioinput',label:'麦克风阵列 (网易虚拟音频设备)',deviceId:'virtual'};
const free={kind:'audioinput',label:'耳机 (HUAWEI FreeClip Hands-Free)',deviceId:'physical'};
const mic={kind:'audioinput',label:'USB 麦克风',deviceId:'usb'};
function fixture({desktop=true,chosen='auto',devices=[virtual,free,mic],hidden=false}={}){
  const calls=[],stopped=[],texts={},inputs={value:chosen,options:[{},{}],appendChild(d){this.options.push(d);},remove(i){this.options.splice(i,1);}};
  const mediaDevices={
    async enumerateDevices(){return hidden&&!calls.length?[]:devices;},
    async getUserMedia(options){
      calls.push(options);
      const id=options.audio.deviceId?.exact??'virtual';
      const track={label:devices.find(d=>d.deviceId===id)?.label,enabled:true,stop:()=>stopped.push(id)};
      return {getAudioTracks:()=>[track],getTracks:()=>[track]};
    }
  };
  const view={navigator:{mediaDevices},desktop,serial:3,localStream:null,muted:false,ctx:{},
    document:{createElement:()=>({})},$:id=>id==='inputChoice'?inputs:{dataset:{}},
    say:(id,value)=>texts[id]=value,show(){},setInterval:()=>1,clearInterval(){},
    window:{AstraLevel:()=>({audible:()=>true,close(){}})}};
  runInNewContext(inputCode,view);
  return {view,calls,stopped,texts,inputs};
}
test('电脑通话优先真实耳机，选择列表不打开麦克风，通话时显示输入',async()=>{
  const {view,calls,inputs,texts}=fixture({devices:[virtual,{...free,kind:'audiooutput',deviceId:'speaker'},{...free,deviceId:'default'},free,mic]});
  await view.displayInputs();
  assert.equal(calls.length,0);
  assert.equal(inputs.options.length,5);
  view.localStream=await view.callMicrophone(3);
  assert.equal(calls.length,1);
  assert.equal(calls[0].audio.deviceId.exact,'physical');
  assert.equal(calls[0].video,false);
  assert.equal(calls[0].audio.echoCancellation,true);
  view.monitorInput();
  assert.equal(texts.inputSignal,'有输入');
  assert.equal(texts.inputDevice,'HUAWEI FreeClip');
  view.muted=true;view.monitorInput();
  assert.equal(texts.inputSignal,'已静音');
  view.clearInputCheck();
});
test('首次授权后才有设备名时停掉错误的虚拟输入，仅使用耳机',async()=>{
  const {view,calls,stopped}=fixture({hidden:true});
  await view.callMicrophone(3);
  assert.deepEqual(calls.map(o=>o.audio.deviceId?.exact),[undefined,'physical']);
  assert.deepEqual(stopped,['virtual']);
});
test('明确选择其他输入、浏览器默认和手机通话都保留原选择',async()=>{
  for(const [opts,want] of [[{chosen:'usb'},'usb'],[{chosen:'browser'},undefined],[{desktop:false},undefined]]){
    const {view,calls}=fixture(opts);
    await view.callMicrophone(3);
    assert.equal(calls.length,1);
    assert.equal(calls[0].audio.deviceId?.exact,want);
  }
});
test('只有网易虚拟设备时提醒改选，取消后不再请求麦克风',async()=>{
  const {view,stopped,calls}=fixture({devices:[virtual]});
  await assert.rejects(view.callMicrophone(3),/virtual-input/);
  assert.deepEqual(stopped,['virtual']);
  await assert.rejects(view.callMicrophone(2),/cancelled/);
  assert.equal(calls.length,1);
});
