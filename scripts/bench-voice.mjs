import {closeSync,mkdtempSync,openSync,rmdirSync,unlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {isAbsolute,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const help=[
  '本机离线语音自检',
  '  node scripts/bench-voice.mjs --zh [--asr]    中文内置示例',
  '  node scripts/bench-voice.mjs --ja [--asr]    日语内置示例',
  '  node scripts/bench-voice.mjs --help          显示帮助',
  '每次只选一种语言。--asr 用合成短句测试本机识别，中文优先 SenseVoice，日语优先 Qwen3-ASR。',
  '使用 local/tts、local/asr 或 ASTRA_QQ_LOCAL 下的标准安装，也会查找 %LOCALAPPDATA% 下的 Programs/BreezeTTS-2 和 BreezeTTS-2-INT4。',
  '仅在个人配置中指定的其他安装目录不会自动识别。',
  '不读取个人配置和导入声线，不联网、不开麦、不播放或保存音频。按 Ctrl+C 中止。'
].join('\n');
const samples={
  zh:{id:'whale',name:'中文',line:'今天天气不错，我们去公园走走吧。',install:'1 或 2（中文 Breeze）'},
  ja:{id:'iro',name:'日语',line:'今日はいい天気ですね。公園を散歩しましょう。',install:'3（日语 Irodori）'}
};

// 配音模块导入时会读取本机配置。先隔离配置，只给出标准模型目录，
// 防止同名的自定义参考音或已导入的声线影响自检。
async function localEngines(){
  const saved=process.env.ASTRA_QQ_LOCAL;
  const root=isAbsolute(saved??'')?saved:fileURLToPath(new URL('../local/',import.meta.url));
  const scratch=mkdtempSync(join(tmpdir(),'dragonbot-bench-'));
  const config=join(scratch,'config.json'),ttsHome=resolve(root,'tts'),dir=join(root,'asr');
  let fd;
  try{
    fd=openSync(config,'wx');
    try{writeFileSync(fd,JSON.stringify({ttsHome}));}finally{closeSync(fd);}
    process.env.ASTRA_QQ_LOCAL=scratch;
    const {localRoot}=await import('../src/paths.mjs');
    if(localRoot!==scratch)throw Error('isolation');
    const {referenceFor,voicePaths}=await import('../src/calls/voice-paths.mjs');
    if(voicePaths.ttsHome!==ttsHome||voicePaths.referenceVoices||voicePaths.referenceSha256)throw Error('isolation');
    const {openSpeech}=await import('../src/calls/live-speech.mjs');
    const {asrAvailable,senseAsr,qwenAsr,startAsr}=await import('../src/calls/local-asr.mjs');
    return {
      voice(language,signal){
        const voiceId=samples[language].id;
        if(!referenceFor(voiceId)?.bundled)return;
        // 固定使用 WAV 或流式 PCM，避免调用外部转码程序。
        const ffmpeg=process.env.ASTRA_FFMPEG;
        delete process.env.ASTRA_FFMPEG;
        try{return openSpeech({language,voiceId,signal,waveGreeting:true});}
        finally{if(ffmpeg!==undefined)process.env.ASTRA_FFMPEG=ffmpeg;}
      },
      recognizer(language,signal){
        const choices=language==='zh'?[senseAsr,qwenAsr]:[qwenAsr,senseAsr];
        const model=choices.find(id=>asrAvailable(dir,id));
        if(!model)return;
        return {model,...startAsr({signal,dir,model,senseLanguage:language==='zh'?'zh':'auto'})};
      }
    };
  }finally{
    if(saved===undefined)delete process.env.ASTRA_QQ_LOCAL;
    else process.env.ASTRA_QQ_LOCAL=saved;
    // 仅删除本次独占创建的文件及空目录，绝不递归清理。
    if(fd!==undefined)unlinkSync(config);
    rmdirSync(scratch);
  }
}

// 与接听页一样，将单声道小端 PCM 按采样区间取平均，转换为 16 kHz。
async function recognitionInput(audio,chunks){
  let rate=24000,raw;
  if(chunks.length)raw=Buffer.concat(chunks.map(s=>Buffer.from(s,'base64')));
  else{
    if(audio.fmt!=='wav')throw Error('format');
    const {parseWav}=await import('../src/calls/voice-import.mjs');
    const {wav,info}=parseWav(Buffer.from(audio.sound,'base64'));
    if(info.channels!==1||info.bits!==16||![24000,48000].includes(info.rate))throw Error('format');
    rate=info.rate;raw=wav.subarray(44);
  }
  const ratio=rate/16000,total=Math.floor(raw.length/2/ratio);
  if(raw.length%2||total<1600||total>16*16000)throw Error('duration');
  const pcm=Buffer.alloc(total*2);
  for(let i=0,at=0;i<total;i++){
    const end=Math.ceil((i+1)*ratio),count=end-at;
    let sum=0;
    while(at<end)sum+=raw.readInt16LE(2*at++);
    pcm.writeInt16LE(Math.round(sum/count),2*i);
  }
  return pcm;
}

export async function benchVoice(argv,{load=localEngines,write=console.log,now=()=>performance.now(),
  signal=new AbortController().signal}={}){
  if(!argv.length||argv.length===1&&argv[0]==='--help'){write(help);return 0;}
  const args=new Set(argv),language=args.has('--zh')?'zh':'ja',asr=args.has('--asr');
  if(args.size!==argv.length||!args.has('--'+language)||args.size!==1+Number(asr)){
    write('请只选 --zh 或 --ja，可另加 --asr。查看用法请加 --help。');return 2;
  }
  const sample=samples[language],ms=n=>Math.round(n)+' ms';
  let phase='准备本机组件',voice,recognizer,pcm;
  try{
    signal.throwIfAborted();
    const engines=await load();
    signal.throwIfAborted();
    write(sample.name+'内置示例 · 单次本机计时，不含网络、对话模型和实际播放。');
    phase='启动配音';
    const start=now();
    voice=engines.voice(language,signal);
    if(!voice){write('缺少内置声线或配音引擎。请检查源码完整性，运行「安装环境.cmd」选 '+sample.install+'。');return 1;}
    await voice.ready;
    signal.throwIfAborted();
    write('配音 '+voice.model+' · 冷启动含预热问候 '+ms(now()-start));
    phase='合成短句';
    const chunks=[],stream=voice.stream;
    let first;
    const begin=now();
    const audio=stream?await stream(sample.line,'warm',signal,part=>{
      first??=now();
      if(asr)chunks.push(part);
    }):await voice.speak(sample.line,'warm',signal);
    const elapsed=now()-begin;
    signal.throwIfAborted();
    if(stream&&first===undefined||!(audio.duration>0))throw Error('audio');
    write('预热后 · '+(stream?'首包 '+ms(first-begin):'整句模式，无独立首包')+' · 整句完成 '+ms(elapsed)+
      ' · 音频时长 '+ms(audio.duration)+' · 合成耗时 / 音频时长 '+(elapsed/audio.duration).toFixed(2));
    if(!asr)return 0;
    voice.close();voice=null;
    phase='转换合成短句';
    pcm=await recognitionInput(audio,chunks);
    signal.throwIfAborted();
    phase='启动识别';
    const loading=now();
    recognizer=engines.recognizer(language,signal);
    if(!recognizer){write('缺少本机识别组件。请运行「安装环境.cmd」选 10（SenseVoice）或 4（Qwen3-ASR）。');return 1;}
    await recognizer.ready;
    signal.throwIfAborted();
    const ready=now();
    phase='识别合成短句';
    const heard=!!(await recognizer.recognize(pcm)).trim();
    signal.throwIfAborted();
    write('识别 '+recognizer.model+' · 冷启动 '+ms(ready-loading)+' · 首次识别 '+ms(now()-ready)+
      (heard?' · 已得到文字':' · 未得到文字')+'。合成样例不能衡量实际通话识别准确率。');
    return heard?0:1;
  }catch(error){
    if(signal.aborted){write('已中止自检。');return 130;}
    write(phase+(error?.code==='speech_timeout'?'超时':'失败')+'。请检查本机组件是否完整、显卡驱动及可用内存。');
    return 1;
  }finally{
    pcm?.fill(0);recognizer?.close();voice?.close();
  }
}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const stop=new AbortController(),cancel=()=>stop.abort();
  process.once('SIGINT',cancel);
  try{process.exitCode=await benchVoice(process.argv.slice(2),{signal:stop.signal});}
  finally{process.off('SIGINT',cancel);}
}
