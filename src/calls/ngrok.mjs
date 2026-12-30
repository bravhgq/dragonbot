import {spawn,spawnSync} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {createReadStream,existsSync,readFileSync,writeFileSync,renameSync,mkdirSync,unlinkSync} from 'node:fs';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {setTimeout as wait} from 'node:timers/promises';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import {localRoot,dataRoot,portableRoot} from '../paths.mjs';

// 只为显式绑定的 Windows 账户和专属域名启动连接器。密钥、程序与配置均不进仓库。
const home=join(localRoot,'ngrok');
const self=fileURLToPath(import.meta.url);
const exe=join(home,'ngrok.exe');
const agentHash='4b1a4bdc018073281a6980de25fd0cd60b4fb203330ac7a5b5bb99d2310acedc';
const devOrigin=/^https:\/\/[a-z0-9][a-z0-9-]{1,61}[a-z0-9]\.ngrok(?:-free)?\.(?:dev|app)$/;
const digest=s=>createHash('sha256').update(s).digest('hex');
// 固定版本来自官方归档。先校验完整 ZIP，再只解出并校验指定文件。
const archive='https://bin.equinox.io/a/bUMDy4i8irm/ngrok-v3-3.39.17-windows-amd64.zip';
const archiveHash='b0d75fede4c1fa52bfe0b258b7d86ed0a950d3579f5f4bc9d920fee7a6cb0ff7';
const configText='version: "3"\nagent:\n  web_addr: false\n  update_check: false\n';
export const validNgrokToken=value=>typeof value==='string'&&/^[A-Za-z0-9._~-]{24,220}$/.test(value);
export function validNgrokRoute(fixed){
  return fixed?.external===true&&fixed.port===5201&&devOrigin.test(fixed.origin);
}
// 兼容旧版银龙已验证的域名。新绑定按伙伴走原有加密隧道存储，避免跨伙伴共用令牌。
const credentials=()=>join(dataRoot(),'astra-ngrok.dpapi');
export function legacyNgrok(fixed){
  if(!validNgrokRoute(fixed)||fixed.ngrokToken||portableRoot)return false;
  const marker=join(home,'binding.sha256');
  return existsSync(marker)&&readFileSync(marker,'ascii').trim()===digest(fixed.origin)&&existsSync(credentials());
}
export function usesNgrok(fixed){
  return validNgrokRoute(fixed)&&(validNgrokToken(fixed.ngrokToken)||fixed.legacyNgrok===true&&legacyNgrok(fixed));
}
async function checkAgent(file){
  const hash=createHash('sha256');
  for await(const block of createReadStream(file))hash.update(block);
  if(hash.digest('hex')!==agentHash)throw Error('integrity');
}
export async function installNgrok(signal,{folder=home,download=fetch,report=()=>{}}={}){
  signal.throwIfAborted();
  const target=join(folder,'ngrok.exe'),config=join(folder,'agent.yml');
  mkdirSync(folder,{recursive:true});
  if(!existsSync(target)){
    report('downloading');
    const pending=target+'.'+randomUUID()+'.tmp';
    try{
      const result=await download(archive,{redirect:'error',signal:AbortSignal.any([signal,AbortSignal.timeout(120000)])});
      if(!result.ok||!result.body)throw Error('download');
      const chunks=[];
      let total=0;
      for await(const chunk of result.body){
        if((total+=chunk.byteLength)>16*1024*1024)throw Error('download');
        chunks.push(chunk);
      }
      const zip=Buffer.concat(chunks);
      if(digest(zip)!==archiveHash)throw Error('integrity');
      const {unzipSync}=await import('fflate');
      const bin=unzipSync(zip,{filter:file=>file.name==='ngrok.exe'})['ngrok.exe'];
      if(!bin||digest(bin)!==agentHash)throw Error('integrity');
      signal.throwIfAborted();
      writeFileSync(pending,bin,{flag:'wx'});
      if(!existsSync(target))renameSync(pending,target);
    }catch(error){
      throw Error(error.message==='integrity'?'integrity':'download');
    }finally{
      try{unlinkSync(pending);}catch{}
    }
  }
  await checkAgent(target);
  signal.throwIfAborted();
  try{writeFileSync(config,configText,{flag:'wx'});}catch(error){if(error.code!=='EEXIST')throw error;}
}
function environment(){
  const env={};
  for(const k of ['SystemRoot','WINDIR','TEMP','TMP','LOCALAPPDATA','USERPROFILE','SystemDrive','COMSPEC','ProgramData']){
    if(process.env[k])env[k]=process.env[k];
  }
  return env;
}
function readSecret(){
  // Windows DPAPI 在当前账户下解密。进程参数、配置文件及诊断输出均不含令牌。
  const shell=join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
  const command="$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; "+
    "$v=[Convert]::FromBase64String([Console]::ReadLine()); "+
    "$b=[Security.Cryptography.ProtectedData]::Unprotect($v,[Text.Encoding]::UTF8.GetBytes('DragonBot.ngrok.v1'),[Security.Cryptography.DataProtectionScope]::CurrentUser); "+
    "[Console]::OpenStandardOutput().Write($b,0,$b.Length);[Array]::Clear($b,0,$b.Length)";
  const r=spawnSync(shell,['-NoProfile','-NonInteractive','-Command',command],{
    windowsHide:true,input:readFileSync(credentials()).toString('base64')+'\n',
    stdio:['pipe','pipe','ignore'],timeout:8000,maxBuffer:512});
  const token=r.stdout?.toString();
  r.stdout?.fill(0);
  if(r.status!==0||!token||!/^[A-Za-z0-9._~-]{24,220}$/.test(token))throw Error('credential');
  return token;
}
function readToken(stream){
  return new Promise((resolve,reject)=>{
    let data='';
    function receive(block){
      data+=block.toString('utf8');
      if(!data.includes('\n')&&data.length<=220)return;
      stream.off('data',receive);
      if(!data.endsWith('\n')||!validNgrokToken(data.slice(0,-1)))return reject(Error('credential'));
      resolve(data.slice(0,-1));
    }
    stream.on('data',receive);
  });
}
async function supervise(legacy){
  let agent,closing=false,ready=false;
  const stop=()=>{
    if(closing)return;
    closing=true;
    agent?.kill();
    process.stdin.destroy();
    if(!agent)process.exit(1);
    setTimeout(()=>process.exit(1),1700).unref();
  };
  process.stdin.on('end',stop).on('error',stop);
  process.stdout.on('error',stop);
  process.on('exit',()=>agent?.kill());
  const secret=legacy?readSecret():await readToken(process.stdin);
  process.stdin.resume();
  await checkAgent(exe);
  if(closing)return;
  // 限制本机管理接口和流量记录，配置不得夹带其他转发目标。
  const config=readFileSync(join(home,'agent.yml'),'utf8').trim().replaceAll('\r','');
  if(!/^version: "3"\nagent:\n  web_addr: false\n  update_check: false(?:\n  proxy_url: http:\/\/127\.0\.0\.1:\d{1,5})?$/.test(config))throw Error('config');
  const env=environment();
  env.NGROK_AUTHTOKEN=secret;
  agent=spawn(exe,['http','http://127.0.0.1:5201','--config=agent.yml','--inspect=false','--log=stdout','--log-format=json'],
    {env,cwd:home,stdio:['ignore','pipe','pipe'],windowsHide:true});
  delete env.NGROK_AUTHTOKEN;
  agent.on('error',stop).on('exit',()=>process.exit(0));
  // 仅转发核实后的域名或公开的错误编号，不向应用输出完整日志。
  let sent=false;
  for(const input of [agent.stdout,agent.stderr])createInterface({input}).on('line',line=>{
    if(closing||ready||line.length>8192)return;
    const error=line.match(/\bERR_NGROK_\d+\b/);
    if(error&&!sent){sent=true;process.stdout.write(error[0]+'\n');return;}
    let record;
    try{record=JSON.parse(line);}catch{return;}
    if(record.msg==='started tunnel'&&devOrigin.test(record.url)){
      ready=true;process.stdout.write(record.url+'\n');
    }
  });
}
if(process.argv[1]===self&&process.argv[2]==='--ngrok-stdio'){
  supervise(process.argv[3]==='legacy').catch(()=>process.exit(1));
}

export async function connectNgrok({signal,onExit,origin,pending=false,token,legacy=false}){
  signal.throwIfAborted();
  if(legacy?!legacyNgrok({origin,external:true,port:5201}):!validNgrokToken(token))throw Error('unbound');
  if(!pending&&!devOrigin.test(origin))throw Error('domain');
  if(!existsSync(exe)||!existsSync(join(home,'agent.yml')))await installNgrok(signal);
  signal.throwIfAborted();
  return new Promise((resolve,reject)=>{
    const worker=spawn(process.execPath,[self,'--ngrok-stdio',legacy?'legacy':'pipe'],{
      cwd:home,env:{...environment(),ASTRA_QQ_LOCAL:localRoot},stdio:['pipe','pipe','ignore'],windowsHide:true});
    const timeout=setTimeout(stop,31000);
    let stopped=false,ready=false;
    function stop(reason){
      if(stopped)return;
      stopped=true;clearTimeout(timeout);signal.removeEventListener('abort',stop);
      worker.stdin.destroy();
      if(!ready)reject(Error(typeof reason==='string'?reason:'ngrok unavailable'));
    }
    function lost(){
      if(stopped)return;
      stop();if(ready)onExit?.();
    }
    signal.addEventListener('abort',stop,{once:true});
    worker.once('error',lost);worker.once('exit',lost);worker.stdin.on('error',lost);
    if(!legacy)worker.stdin.write(token+'\n');
    createInterface({input:worker.stdout}).once('line',url=>{
      if(stopped)return;
      if(/^ERR_NGROK_\d+$/.test(url))return stop(url);
      if(!devOrigin.test(url)||origin&&origin!==url)return stop('ngrok domain mismatch');
      clearTimeout(timeout);ready=true;resolve({origin:url,stop});
    });
  });
}

// 首次只绑定一个空监听器发现分配的域名。再次启动连接器后用项目原有的随机挑战检验回源。
export async function verifyNgrok({signal,probe,connect=connectNgrok,report=()=>{},pause=1200,token}){
  const blocked=createServer((_req,res)=>{res.writeHead(404);res.end();});
  let tunnel;
  try{
    signal.throwIfAborted();
    blocked.listen(5201,'127.0.0.1');
    await once(blocked,'listening',{signal});
    report('connecting');
    tunnel=await connect({pending:true,signal,token});
    if(!devOrigin.test(tunnel.origin))throw Error('domain');
  }finally{
    tunnel?.stop();
    blocked.close();blocked.closeAllConnections();
  }
  const fixed={origin:tunnel.origin,port:5201,external:true};
  await wait(pause,undefined,{signal});
  report('verifying');
  const checked=await probe(fixed,signal,{expose:opts=>connect({...opts,origin:fixed.origin,pending:true,token})});
  if(checked!=='verified')throw Error(checked);
  return fixed;
}
