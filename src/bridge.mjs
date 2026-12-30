import {installCompanion,companion,contextPolicy,profileDir} from './companion.mjs';
import {configureProvider,forCall,request} from './chat/provider.mjs';
import {describeFrame} from './subscription/text.mjs';
import {checkSubscription,closeSubscriptions} from './subscription/codex.mjs';
import * as subscriptionClient from './subscription/codex.mjs';
import {loadAvatar} from './calls/avatar.mjs';
import {judgeReaction} from './calls/aux-reaction.mjs';
import {createBili} from './bilibili/bili.mjs';
import QRCode from 'qrcode-terminal/vendor/QRCode/index.js';
import levels from 'qrcode-terminal/vendor/QRCode/QRErrorCorrectLevel.js';
import { createInterface } from 'node:readline';
import { createCalls } from './calls/live.mjs';
import {openPhoneSettings,phoneControl} from './calls/phone-tunnel.mjs';
import {probeFixed} from './calls/live-tunnel.mjs';
import {quickStandby} from './calls/quick-standby.mjs';
import {openAvatarStudio} from './calls/avatar-studio.mjs';
import { readSilver,readFrost,readSugar } from './calls/voice-settings.mjs';
import {nativeStudio} from './calls/native-studio.mjs';
import {installReferenceLibrary,configuredReferences,voicePaths,breezeHome,breezeInt4Home} from './calls/voice-paths.mjs';
import {openReferenceLibrary,breezeTranscripts} from './calls/voice-import.mjs';
import {rvcCatalog,rvcMenu} from './calls/rvc-settings.mjs';
import {canConvert} from './calls/live-vc-worker.mjs';
import {asrAvailable,qwenAsr} from './calls/local-asr.mjs';
import {hasModel,modelAvailability} from './calls/live-speech.mjs';
import {changedRoutes,modelFor} from './calls/tts-models.mjs';
import {styleMenu} from './calls/voice-styles.mjs';
import {callRanges,captionMenu} from './calls/call-options.mjs';
import { createDialogue } from './chat/dialogue.mjs';
import {createSearch} from './search/search.mjs';
import { answer,searchWeb,readExa,composeSearch,composeInvite,countInput,summarize,reviewCall,biliModel } from './chat/model.mjs';
import { sendQQ } from './chat/replies.mjs';
import {createVoiceReplies} from './chat/voice-reply.mjs';
import { readPictures } from './chat/vision.mjs';
import { createRecall } from './memory/recall.mjs';
import { companionScope,openVault } from './memory/vault.mjs';
import { mkdirSync } from 'node:fs';
import {dataRoot} from './paths.mjs';

// The only stdout reader is the GUI. No message text or exception bodies are logged.
const emit=(type,extra={})=>process.stdout.write(JSON.stringify({type,...extra})+'\n');
let key=process.env.OPENAI_API_KEY;
delete process.env.OPENAI_API_KEY;
const recall=createRecall();
let bot, endScan, configure, editMemory, localCall, localBili, disconnect, refreshRvc, active=false, memoryKey, testOnce=false, liveOnce=false;
const sharedRoot=dataRoot();
let searchKey='',folder=sharedRoot,pendingLogin,pendingChoices,confirmBinding=false,subscriptionCatalog;
let studio,native,phone,voiceLibrary,importVoice,reloadVoices,voiceChanges,voiceReplies,changeQQ,closing=false;
const input=createInterface({input:process.stdin,terminal:false});
const fatal=()=>{emit('failed');setTimeout(()=>process.exit(1),200);};
process.stdout.on('error',()=>process.exit(0));
process.on('uncaughtException',fatal);
process.on('unhandledRejection',fatal);
function matrixOf(link){
  const qr=new QRCode(-1,levels.M);qr.addData(link);qr.make();
  return qr.modules.map(row=>row.map(v=>v?'1':'0').join(''));
}
function showQR(link){
  if(new URL(link).origin!=='https://q.qq.com')throw new Error('Unexpected QR host');
  emit('qr',{matrix:matrixOf(link)});
}
function offerBinding(login){
  pendingLogin=login;
  pendingChoices=null;
  emit('binding',{login});
}
async function bind(){
  const {startQrConnect}=await import('@tencent-connect/qqbot-connector');
  if(closing)return;
  endScan=startQrConnect({
    onQrDisplayed:showQR, onQrExpired:()=>emit('refresh'),
    onSuccess:items=>{
      const choices=new Map();
      for(const item of items??[]){
        const appId=String(item?.appId??'');
        if(!/^[a-zA-Z0-9_-]{1,64}$/.test(appId)||!item?.appSecret)continue;
        choices.set(appId,{appId,appSecret:item.appSecret,userOpenid:item.userOpenid||''});
      }
      if(!choices.size)return emit('badScan');
      if(confirmBinding&&choices.size>1){
        pendingChoices=choices;
        return emit('chooseBot',{apps:[...choices.keys()]});
      }
      const login=choices.values().next().value;
      if(confirmBinding){
        offerBinding(login);
      }else{
        emit('vault',{login});
        startProfile(login);
      }
    },
    onFailure:()=>emit('badScan')
  },{displayQrCodeToConsole:false});
}
let standby,qqReady=false;
function syncStandby(){
  if(!standby)return;
  let quick=false;
  try{quick=phone?.standby()===true;}catch{}
  standby.set(qqReady&&quick&&!closing);
}
function startProfile(login){
  let scope,calls,uploadQQVoice;
  // 按伙伴设置预热，只有绑定 QQ 在线且明确勾选临时隧道预热时才创建外网入口。
  if(login)standby=quickStandby();
  const exa=createSearch({deepseekKey:searchKey,folder:sharedRoot});
  const bili=createBili({
    exa,model:job=>biliModel(key,job),
    open:()=>openVault(folder,memoryKey,'bili-account:'+scope.app,scope.owner),
    notify:({qrURL,...visible})=>emit('biliState',{...visible,...(qrURL?{matrix:matrixOf(qrURL)}:{})})
  });
  const menu=voiceLibrary.menu(configuredReferences());
  let priorVoices=menu.voices;
  const ttsOptions=menu.voices.map(({id,language})=>({id,language}));
  reloadVoices=(changed=false,editedId)=>{
    const next=voiceLibrary.menu(configuredReferences());
    const before=ttsOptions.find(v=>v.id===editedId);
    const after=next.voices.find(v=>v.id===editedId);
    // A restriction removes this ID from just one language picker. Edits
    // that only rename or broaden support must leave existing choices alone.
    const dropped=next.voiceRevision&&before&&(!after||(after.language&&after.language!==before.language))
      ?before.id:undefined;
    ttsOptions.splice(0,ttsOptions.length,...next.voices.map(({id,language})=>({id,language})));
    emit('voiceMenu',{...styleMenu(next,modelFor,voicePaths.breezeEmotion),changed,removed:dropped});
    if(next.voiceRevision){
      const routes=changedRoutes(priorVoices,next.voices);
      priorVoices=next.voices;
      dialogue.refreshVoices(dropped,routes);
    }
  };
  importVoice=req=>{
    const shared=configuredReferences();
    const outcome=req.kind==='voiceEdit'?voiceLibrary.edit(req,shared):
      voiceLibrary.ingest(req,shared);
    if(outcome.result==='ok'||outcome.result==='conflict'){
      reloadVoices(outcome.result==='ok',outcome.id);
    }
    return outcome;
  };
  const rvc=rvcCatalog();
  // Private one-time panel message. Never add the file catalog to call
  // context, status.json, model instructions or the phone API.
  const captionModels=captionMenu(companion,{catalog:subscriptionCatalog,hasApi:!!key});
  emit('callMenu',{ranges:callRanges,...styleMenu(menu,modelFor,voicePaths.breezeEmotion),captionModels:captionModels.map(({id,name,hint})=>({id,name,hint})),rvc:rvcMenu(rvc),
    engines:{models:modelAvailability(),ja:hasModel('ja'),zh:hasModel('zh'),breezeStreaming:voicePaths.breezeStreaming,
      asr:asrAvailable(),qwenAsr:asrAvailable(undefined,qwenAsr)}});
  voiceReplies=createVoiceReplies({upload:(target,clip)=>uploadQQVoice(bot,target,clip),
    onPhase:phase=>emit('qqSpeech',{phase})});
  const dialogue=createDialogue({bili,voiceReplies,rvc,canConvert,captionModels,contextPolicy:contextPolicy(companion,subscriptionCatalog),ttsVoices:ttsOptions,voiceChanges,
    onNativeMenu:menu=>emit('nativeMenu',menu),
    owner:login?.userOpenid,recall,silverVoice:readSilver(folder),frostVoice:readFrost(folder),sugarVoice:readSugar(folder),
    voiceFactory:!key&&companion.callSource==='api'?undefined:hooks=>calls=createCalls({
      ...hooks,key:companion.callSource==='api'&&!companion.localAsr?key:undefined,subscription:companion.callSource==='subscription',
      localAsr:companion.localAsr,localService:companion.callSource,
      describe:forCall((jpeg,screen,signal,context)=>describeFrame(jpeg,screen,signal,context,
        (payload,options)=>request(key,payload,options))),
      delegate:forCall(hooks.delegate),translate:companion.localAsr?undefined:forCall(hooks.translate),
      phoneRoute:()=>phone.route(),prewarm:true,residentSpeech:voiceReplies,standby,
      voiceStreaming:id=>priorVoices.find(clip=>clip.id===id)?.breezeStreaming!==false,
      companionName:companion.name,avatar:()=>loadAvatar(undefined,companion.avatar),
      ...(!companion.legacy?{artwork:()=>null}:{}),
      onStatus:(phase,url,local,expiresAt)=>{
      if(phase==='opening')native?.cancel();
      if(phase==='opening'&&companion.callSource==='subscription'&&!companion.localAsr)subscriptionClient.prepareSubscription?.();
      // Only the panel's private pipe receives the loopback capability.
      if(local?.desktop)emit('liveStatus',{phase,desktop:true,video:local.video,...(local.wake?{wake:true}:{}),
        ...(local.portUnavailable?{portUnavailable:true}:{}),...(url?{localUrl:url,expiresAt}:{})});
      else emit('liveStatus',{phase,...(local?.fixed?{fixed:true,phoneIssue:local.phoneIssue}:{}),
        ...(url?{matrix:matrixOf(url),expiresAt}:{})});
    }}),
    setOwner:id=>{login.userOpenid=id;qqReady=!!id;emit('vault',{login});},
    send:(target,txt,seq)=>sendQQ(bot,target,txt,seq),
    openStorage:id=>{
      // With PIN pairing this runs only after the owner has been verified.
      scope=companionScope(folder,memoryKey,companion.id,login?.appId,id);
      phone=phoneControl({settings:openPhoneSettings(folder,memoryKey,scope.app,{legacy:companion.id==='astra'}),probe:probeFixed,
        busy:()=>!!calls?.busy,notify:data=>emit('phoneTunnel',data)});
      void phone.handle({action:'read'});
      const storage=openVault(folder,memoryKey,scope.app,scope.owner);
      if(qqReady)syncStandby();
      return storage;
    },
    readImages:items=>readPictures(items,{token:()=>bot.api.getToken()}),
    ask:(hist,txt,context)=>answer(key,hist,txt,context),
    count:(hist,txt,context)=>countInput(key,hist,txt,context),
    summarize:(prior,turns)=>summarize(key,prior,turns),
    reviewCall:forCall(input=>reviewCall(key,input)),
    judge:forCall((choices,text,options)=>judgeReaction(key,choices,text,options)),
    search:(query,time,style,signal)=>searchWeb(key,query,time,style,signal),
    exa,readExa:(query,time,style,pages,signal)=>readExa(key,query,time,style,pages,signal),
    composeSearch:(input,signal)=>composeSearch(key,input,signal),
    composeInvite:input=>composeInvite(key,input),
    publishSources:items=>emit('sources',{items}),report:emit
  });
  native=companion.callSource!=='api'||companion.localAsr?undefined:nativeStudio({key,dialogue,calling:()=>!!calls?.busy,
    progress:(request,stage)=>emit('nativeProgress',{request,stage})});
  configure=dialogue.configure;
  editMemory=dialogue.editMemory;
  refreshRvc=dialogue.refreshRvc;
  localCall=dialogue.localCall;
  localBili=dialogue.localBili;
  disconnect=dialogue.disconnect;
  function connected(){
    dialogue.ready();
    qqReady=!!login?.userOpenid;
    syncStandby();
    if(liveOnce){
      liveOnce=false;
      void dialogue.inviteOwnerOnce().catch(()=>emit('liveDelivery',{delivery:'unconfirmed'}));
    }
    if(testOnce){
      testOnce=false;
      void dialogue.tick({test:true});
    }
  }
  setInterval(()=>{void dialogue.tick();void dialogue.publicTick()?.catch(()=>{});},60000).unref();
  if(!login)return dialogue.localReady();

  // No QQ imports, connection or QR request on the local-only path. Even
  // when QQ is configured, its gateway is never a prerequisite for Live.
  let transport=0,retryLogin;
  const offline=reason=>{
    qqReady=false;
    syncStandby();
    return login.userOpenid?dialogue.localReady(reason):emit(reason);
  };
  async function setQQ(enabled,delay=5000){
    clearTimeout(retryLogin);
    const epoch=++transport;
    const current=()=>!closing&&epoch===transport;
    const old=bot;
    bot=undefined;
    old?.stop();
    if(!enabled)return offline('paused');
    offline('connecting');
    try{
      const [{QQBot},voice]=await Promise.all([import('@tencent-connect/qqbot-nodejs'),import('./chat/qq-voice.mjs')]);
      if(!current())return;
      uploadQQVoice=voice.uploadQQVoice;
      bot=new QQBot({appId:String(login.appId),appSecret:login.appSecret,markdownSupport:false});
      let online=false;
      const ready=()=>{if(current()){online=true;connected();}};
      bot.on('ready',ready);
      bot.on('resumed',ready);
      bot.on('disconnected',ev=>{
        if(!current())return;
        online=false;
        offline(ev?.willReconnect?'retry':'disconnected');
      });
      bot.on('error',()=>{if(current()&&!online)offline('retry');});
      bot.on('message',(_ctx,msg)=>{if(current()&&online)return dialogue.handle(msg);});
      await bot.start();
    }catch(e){
      if(current()){
        transport++;
        // 启动时网络可能尚未就绪。只重试网络错误和网关暂时不可用，不重试凭据错误或封禁。
        if(login.userOpenid&&e?.code!=='GATEWAY_FATAL_CLOSE'&&
           /^(?:Network error getting access_token:|Token fetch failed: HTTP 50[234]\b)/.test(e?.message??'')){
          const generation=transport;
          offline('retry');
          retryLogin=setTimeout(()=>{
            if(!closing&&generation===transport)void setQQ(true,Math.min(delay*2,60000));
          },delay).unref();
          return;
        }
        offline(e?.code==='GATEWAY_FATAL_CLOSE'?'blocked':'badLogin');
      }
    }
  }
  changeQQ=enabled=>{if(login.userOpenid)void setQQ(enabled);};
  void setQQ(login.paused!==true);
}
input.on('line',async line=>{
  if(active){
    // The panel escapes Unicode on stdin. Allow one full exchange only on the
    // private memory channel; other controls keep their original bounds.
    if(line.length>100000)return;
    let item;
    try{item=JSON.parse(line);}catch{return;}
    if(item?.type==='selectBot'&&pendingChoices){
      const login=pendingChoices.get(item.appId);
      if(login)offerBinding(login);
      return;
    }
    if(item?.type==='confirmBinding'&&pendingLogin){
      const login=pendingLogin;
      pendingLogin=null;
      if(item.accepted===true)startProfile(login);
      return;
    }
    if(item?.type==='qqConnection'&&typeof item.enabled==='boolean'){
      changeQQ?.(item.enabled);
      return;
    }
    if(item?.type==='memory'){
      if(!Number.isSafeInteger(item.request)||item.request<1)return;
      let response;
      try{response=editMemory?.(item)??{result:'offline'};}catch{response={result:'error'};}
      emit('memoryResult',{request:item.request,...response});
      return;
    }
    if(item?.type==='nativeVoice'){
      if(item.action==='cancel'){native?.cancel();return;}
      if(!Number.isSafeInteger(item.request)||item.request<1)return;
      let response;
      try{
        response=line.length>30000?{result:'invalid'}:await native?.handle(item)??{result:'offline'};
      }catch{response={result:'failed'};}
      if(!closing)emit('nativeResult',{request:item.request,...response});
      return;
    }
    const voiceImport=item?.type==='import'&&['voice','voiceEdit'].includes(item.kind);
    if(line.length>(voiceImport?32768:8192))return;
    if(item?.type==='refreshVoices'){reloadVoices?.(false,item.removed);return;}
    if(item?.type==='import'||item?.type==='export'){
      if(!Number.isSafeInteger(item.request)||item.request<1||!['preview','apply'].includes(item.action))return;
      let response;
      try{
        if(item.kind==='memory')response=editMemory?.(item);
        if(item.type==='import'&&['voice','voiceEdit'].includes(item.kind))response=importVoice?.(item);
      }catch{response={result:'file'};}
      emit('importResult',{request:item.request,...(response??{result:'offline'})});
      return;
    }
    if(item?.type==='phoneTunnel'){
      if(phone)await phone.handle(item);
      else emit('phoneTunnel',{result:'offline'});
      syncStandby();
      return;
    }
    if(line.length>160)return;
    if(item?.type==='audition'){
      if(item.cancel===true){voiceReplies?.cancelAudition();return;}
      if(!Number.isSafeInteger(item.request)||item.request<1||typeof item.voiceId!=='string'||
         !/^[a-z][a-z0-9_-]{0,30}$/.test(item.voiceId)||!['ja','zh'].includes(item.language))return;
      native?.cancel();
      let result;
      try{result=await voiceReplies?.audition(item.language,item.voiceId);}catch{}
      emit('auditionResult',{request:item.request,...(result??{result:'failed'})});
      return;
    }
    if(item?.type==='avatarStudio'){
      try{
        if(!studio||studio.closed)studio=await openAvatarStudio(undefined,{selection:companion.avatar});
        emit('avatarStudio',{localUrl:studio.url});
      }catch{emit('avatarStudio');}
      return;
    }
    if(item?.type==='refreshRvc'&&refreshRvc){
      native?.refresh();
      const catalog=rvcCatalog();
      emit('rvcMenu',{rvc:rvcMenu(catalog),...refreshRvc(catalog)});
      return;
    }
    if(item?.type==='bili'&&['login','cancel','logout','resume'].includes(item.action)){
      await localBili?.(item.action);return;
    }
    if(item?.type==='call'&&['new','end','desktop-voice','desktop-video','desktop-wake'].includes(item.action)){
      const accepted=await localCall?.(item.action);
      if(!accepted&&item.action.startsWith('desktop-'))emit('desktopDeclined',item.action==='desktop-wake'?{wake:true}:{});
      return;
    }
    if(item?.type!=='preference')return;
    if(['callSound','voiceChoice','rvcModel','rvcIndex','rvcIndexRate','rvcPitch'].includes(item.name))native?.cancel();
    const reason=configure?.(item.name,item.value)??'unavailable';
    if(reason!=='ok')emit('preferenceError',{reason});
    return;
  }
  active=true;
  const config=JSON.parse(line);
  const {login}=config;
  try{
    installCompanion(config.profile);
    if(config.enableDeepSearch===true)searchKey=config.deepseekKey??'';
    folder=profileDir(folder,companion.id);
    const transcripts=new Map([...breezeTranscripts(breezeInt4Home()),...breezeTranscripts(breezeHome())]);
    voiceLibrary=openReferenceLibrary(sharedRoot,transcripts,voicePaths);
    voiceChanges=config.voiceChanges;
    installReferenceLibrary(voiceLibrary);
    confirmBinding=config.confirmBinding===true;
    if(config.openaiKey!==undefined)key=config.openaiKey;
    const sources=[companion.chatSource,companion.callSource,companion.auxSource];
    if(!sources.includes('api'))key=undefined;
    if(typeof key!=='string'&&key!=null||key&&!/^[\x21-\x7e]{1,4096}$/.test(key))throw Error('credential');
    if(sources.includes('deepseek')&&!config.deepseekKey)return emit('noKey');
    if(companion.chatSource!=='subscription')configureProvider(config.customKey,undefined,config.deepseekKey);
  }catch{return emit('invalidProfile');}
  memoryKey=Buffer.from(config.memoryKey,'base64');
  if(memoryKey.length!==32)return emit('memoryError');
  liveOnce=config.liveOnce===true&&!!login?.userOpenid;
  testOnce=!liveOnce&&config.testOnce===true && !!login?.userOpenid;
  if(!key&&companion.chatSource==='api'&&companion.callSource==='api')return emit('noKey');
  mkdirSync(folder,{recursive:true});
  // Resolve the active Codex default once per worker, alongside local warmup.
  // A missing CLI must not prevent a separate API call connection starting.
  const liveSubscription=companion.callSource==='subscription'&&!companion.localAsr;
  await Promise.all([recall.warm(),companion.chatSource==='subscription'||liveSubscription?
    checkSubscription({chatOnly:true,captionPicker:liveSubscription,keepReady:!!login?.userOpenid&&!login.paused&&config.scan!==true}).then(catalog=>{
      subscriptionCatalog=catalog;
      if(companion.chatSource==='subscription')configureProvider(config.customKey,catalog,config.deepseekKey);
    }):undefined]);
  if(closing)return;
  if(config.scan===true){
    try{await bind();}catch{emit('badScan');}
  }else if(!login)startProfile(null);
  else if(login.appId&&login.appSecret&&login.userOpenid)startProfile(login);
  else emit('badVault');
});
input.on('close',()=>{
  closing=true;
  standby?.set(false);
  phone?.cancel();
  native?.close();
  studio?.close();
  disconnect?.();endScan?.();bot?.stop();
  // Give the live sideband a brief chance to flush session.close.
  if([companion.chatSource,companion.callSource,companion.auxSource].includes('subscription')){
    setTimeout(()=>void closeSubscriptions().finally(()=>process.exit(0)),350);
  }else setTimeout(()=>process.exit(0),350).unref();
});
