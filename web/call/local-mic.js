// Loaded both by the page and as an AudioWorklet. Only utterances leave the
// browser, never a live microphone stream. Keep a short lead-in for consonants.
(()=>{
  'use strict';
  const rate=16000,frame=320,lead=12,maxFrames=700;
  function segmenter(inputRate,emit,asrPauseMs,autoPause,activity){
    const pause=Number.isInteger(asrPauseMs)&&asrPauseMs>=100&&asrPauseMs<=5000?asrPauseMs:600;
    const tail=Math.ceil(pause/(1000*frame/rate));
    const adaptive=autoPause===true&&pause===600;
    let input=0,sum=0,n=0,pos=0,energy=0,peak=0,chunk=new Int16Array(frame);
    let before=[],parts=[],attack=0,quiet=0,floor=0.0012,more=false;
    let span=0,voiced=0,run=0,unvoiced=0,talking=false,hesitated=false;
    // 起声提示只调节本机播放音量。过滤直流、低频震动、敲击和高频噪声，
    // 送给识别器的原始语音及前后留白仍使用原来的宽松能量门限。
    function voiceLike(samples,rms){
      if(peak>6*rms)return false;
      let sum=0,change=0;
      for(let i=0;i<frame;i++){
        sum+=samples[i];
        if(i)change+=(samples[i]-samples[i-1])**2;
      }
      const power=energy*32767**2-sum**2/frame;
      return change>power*.00065&&change<power*.65;
    }
    function hint(next){
      if(next===talking)return;
      talking=next;activity?.(next);
    }
    function send(continuePhrase){
      // A long utterance can reach the packet limit in the middle of a
      // pause. Carry those quiet frames forward so the wait is counted once.
      const carry=continuePhrase?quiet:0;
      const end=continuePhrase?parts.length-carry:parts.length-Math.max(0,quiet-6);
      const block=new Int16Array(end*frame);
      for(let i=0;i<end;i++)block.set(parts[i],i*frame);
      emit({pcm:block.buffer,more:continuePhrase,continuing:more,quietMs:quiet*frame*1000/rate});
      parts=carry?parts.slice(end):[];more=continuePhrase;attack=0;quiet=carry;
      if(!more){
        hint(false);
        span=voiced=run=unvoiced=0;hesitated=false;
      }
    }
    function accept(samples){
      const rms=Math.sqrt(energy/frame);
      const threshold=Math.max(0.0045,Math.min(0.025,floor*2.9));
      const audible=rms>(parts.length||more?threshold*0.68:threshold)&&peak>0.008;
      if(activity||adaptive){
        const voice=audible&&rms>=threshold&&voiceLike(samples,rms);
        run=voice?run+1:0;unvoiced=voice?0:unvoiced+1;
        if(voice)voiced++;
        if(run>=5)hint(true);
        else if(unvoiced>=25)hint(false);
      }
      if(parts.length||more){
        parts.push(samples);
        span++;
        if(audible&&quiet>=7)hesitated=true;
        quiet=audible?0:quiet+1;
        // 只缩短连贯、清晰的短句。长句、犹豫停顿和手动设定均保留完整等待时间。
        const short=adaptive&&!more&&!hesitated&&span-quiet<=36&&voiced>=6&&voiced*2>=span-quiet;
        if(quiet>=(short?18:tail))send(false);
        else if(parts.length>=maxFrames)send(true);
      }else{
        before.push(samples);
        if(before.length>lead)before.shift();
        if(!audible){floor=floor*0.97+rms*0.03;voiced=0;}
        attack=audible?attack+1:0;
        if(attack>=3){parts=before;before=[];span=attack;}
      }
    }
    return buffer=>{
      for(let i=0;i<buffer.length;i++){
        sum+=buffer[i];n++;
        input+=rate;
        if(input<inputRate)continue;
        const value=Math.max(-1,Math.min(1,sum/n));
        sum=n=0;
        // Some hands-free headsets expose narrowband audio. Preserve its
        // duration when the device sample rate falls below the ASR rate.
        do{
          input-=inputRate;
          energy+=value*value;peak=Math.max(peak,Math.abs(value));
          chunk[pos++]=Math.round(value*32767);
          if(pos===frame){
            accept(chunk);
            chunk=new Int16Array(frame);pos=energy=peak=0;
          }
        }while(input>=inputRate);
      }
    };
  }
  if(typeof registerProcessor==='function'){
    registerProcessor('dragonbot-listen',class extends AudioWorkletProcessor{
      constructor(){
        super();
        this.port.onmessage=({data})=>{
          this.push=data.on?segmenter(sampleRate,packet=>{
            // Main-thread delivery can lag the audio clock in a background tab.
            if(data.timed)packet.clock=currentTime;
            this.port.postMessage({...packet,epoch:data.epoch},[packet.pcm]);
          },data.asrPauseMs,data.autoPause,data.activity?
            talking=>this.port.postMessage({talking,epoch:data.epoch,clock:currentTime}):null):null;
        };
      }
      process(inputs){
        const samples=inputs[0]?.[0];
        if(this.push&&samples)this.push(samples);
        return true;
      }
    });
    return;
  }
  async function microphone(ctx,stream,send,error,asrPauseMs,boundary,{autoPause=false,activity}={}){
    let node,push,epoch=0,on=false,closed=false,serial=0,phrase=0,waiting=0;
    let talking=false;
    function hint(next){
      if(talking===next)return;
      talking=next;activity?.(next);
    }
    let abort=new AbortController(),flight=Promise.resolve();
    const source=ctx.createMediaStreamSource(stream),silent=ctx.createGain();
    silent.gain.value=0;
    function queue(data){
      if(!on||closed||data.epoch!==epoch)return;
      if(typeof data.talking==='boolean'){
        if(!data.talking||!(ctx.currentTime-data.clock>.3))hint(data.talking);
        return;
      }
      const seq=++serial;
      if(!data.continuing)phrase=seq;
      // 丢包也占用序号，避免服务端把断开的语音拼在一起。队列恢复后从下一句重新发送。
      if(!phrase||waiting>=3){
        new Uint8Array(data.pcm).fill(0);
        if(phrase){phrase=0;error('slow');}
        return;
      }
      const entry={seq,phrase,more:data.more};
      if(boundary&&!data.more){
        const queued=Number.isFinite(data.clock)?Math.max(0,ctx.currentTime-data.clock)*1000:0;
        boundary(seq,data.quietMs,performance.now()-queued);
      }
      const signal=abort.signal;
      waiting++;
      flight=flight.then(async()=>{
        if(!signal.aborted)await send(data.pcm,entry,signal);
      }).catch(e=>{if(!signal.aborted)error(e?.reason||'network');}).finally(()=>{
        new Uint8Array(data.pcm).fill(0);
        waiting--;
      });
    }
    if(ctx.audioWorklet&&window.AudioWorkletNode){
      try{
        await ctx.audioWorklet.addModule('/local-mic.js');
        node=new AudioWorkletNode(ctx,'dragonbot-listen',{channelCount:1,channelCountMode:'explicit'});
        node.port.onmessage=e=>queue(e.data);
        node.onprocessorerror=()=>{if(!closed)error('audio');};
      }catch{} // Older embedded browsers can fall back to a local processor.
    }
    if(!node){
      node=ctx.createScriptProcessor(2048,1,1);
      node.onaudioprocess=e=>push?.(e.inputBuffer.getChannelData(0));
    }
    source.connect(node);node.connect(silent);silent.connect(ctx.destination);
    function enable(next){
      if(closed||next===on)return;
      on=next;epoch++;
      if(!on){phrase=0;hint(false);abort.abort();abort=new AbortController();}
      if(node.port)node.port.postMessage({on,epoch,asrPauseMs,timed:!!boundary,autoPause,activity:!!activity});
      else push=on?segmenter(ctx.sampleRate,data=>queue({...data,epoch}),asrPauseMs,autoPause,activity&&hint):null;
    }
    return {enable,get busy(){return talking||waiting>0;},get talking(){return talking;},close(){
      if(closed)return;
      enable(false);closed=true;abort.abort();
      if(node.port){node.port.onmessage=null;node.port.close();}
      else node.onaudioprocess=null;
      source.disconnect();node.disconnect();silent.disconnect();
    }};
  }
  window.AstraLocalMic=microphone;
})();
