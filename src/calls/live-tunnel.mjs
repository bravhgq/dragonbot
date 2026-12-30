import {spawn} from 'node:child_process';
import {createHash,randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {createReadStream} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {dirname} from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
import {resolve4} from 'node:dns/promises';
import {localRoot,tunnelExe as exe,tunnelSha256 as checksum} from '../paths.mjs';
import {defaultDuration,longestDuration,defaultInviteMs,maxInviteMs} from './call-options.mjs';
import {validFixedRoute,validTunnelToken} from './phone-tunnel.mjs';
import {usesNgrok,connectNgrok} from './ngrok.mjs';

const self=fileURLToPath(import.meta.url);
const dir=dirname(exe);
const allowed=/^https:\/\/[a-z0-9][a-z0-9-]{2,61}[a-z0-9]\.trycloudflare\.com$/;
function environment(){
  // No API keys, credentials, inherited proxy settings, Node options or
  // personal cloudflared configuration are passed to the tunnel.
  return {SystemRoot:process.env.SystemRoot,Path:process.env.Path,TEMP:process.env.TEMP,
    TMP:process.env.TMP,USERPROFILE:dir,HOME:dir};
}

// The Node supervisor resolves the pinned binary again in a fresh process.
// Only it needs the location of the installed overlay.
export function supervisorOptions(){
  return {cwd:dir,env:{...environment(),ASTRA_QQ_LOCAL:localRoot},
    windowsHide:true,stdio:['pipe','pipe','ignore']};
}

// A tiny supervisor holds a pipe to the owning worker. Closing the app or
// abruptly losing that pipe kills this single tunnel, even on Windows.
// Leave time for tunnel setup, the waiting invitation and negotiation.
// The owner's pipe still closes the process immediately on hang-up.
export function tunnelLifetime(duration,inviteLifetime){
  const ms=Number(duration),wait=Number(inviteLifetime);
  const call=Number.isSafeInteger(ms)&&ms>0&&ms<=longestDuration?ms:defaultDuration;
  const invitation=Number.isSafeInteger(wait)&&wait>0&&wait<=maxInviteMs?wait:defaultInviteMs;
  return call+invitation+6*60000;
}
// A named tunnel consumes its dashboard configuration. Keep its token out
// of command lines, the supervisor environment, logs and temporary files.
export function connectorOptions(port,token){
  const env=environment();
  const args=['tunnel','--no-autoupdate','--protocol','http2','--metrics','127.0.0.1:0',
    '--management-diagnostics=false'];
  if(token!==undefined){
    if(!validTunnelToken(token))throw Error('invalid connector');
    env.TUNNEL_TOKEN=token;
    args.push('run');
  }else args.push('--url','http://127.0.0.1:'+port);
  return {args,options:{cwd:dir,env,windowsHide:true,stdio:['ignore','pipe','pipe']}};
}
function readToken(stream){
  return new Promise((resolve,reject)=>{
    let line='';
    function receive(data){
      line+=data.toString('utf8');
      if(line.length<=4096&&!line.includes('\n'))return;
      stream.off('data',receive);
      if(!line.endsWith('\n')||!validTunnelToken(line.slice(0,-1)))return reject(Error('connector'));
      resolve(line.slice(0,-1));
    }
    stream.on('data',receive);
  });
}
async function supervise(port,duration,fixed,inviteLifetime){
  if(!/^\d{1,5}$/.test(port)||+port<1024||+port>65535)return process.exit(2);
  let child,stopped=false;
  const stop=()=>{
    if(stopped)return;
    stopped=true;
    child?.kill();
    process.stdin.destroy();
    if(!child)process.exit(0);
    setTimeout(()=>process.exit(0),1800).unref();
  };
  process.on('exit',()=>child?.kill());
  process.stdin.on('end',stop).on('error',stop);
  process.stdout.on('error',stop);
  setTimeout(stop,tunnelLifetime(duration,inviteLifetime)).unref();
  const token=fixed?await readToken(process.stdin):undefined;
  process.stdin.resume();
  const hash=createHash('sha256');
  for await(const block of createReadStream(exe))hash.update(block);
  if(hash.digest('hex')!==checksum||stopped)return process.exit(3);
  const {args,options}=connectorOptions(port,token);
  child=spawn(exe,args,options);
  delete options.env.TUNNEL_TOKEN;
  child.once('error',()=>process.exit(4));
  child.once('exit',()=>process.exit(stopped?0:5));
  let buffer='',announced=false;
  function inspect(b){
    if(announced)return;
    buffer=(buffer+b.toString()).slice(-8000);
    const url=fixed?'registered':buffer.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com\b/)?.[0];
    if((fixed||allowed.test(url))&&buffer.includes('Registered tunnel connection')){
      announced=true;
      process.stdout.write(url+'\n');
    }
  }
  child.stdout.on('data',inspect);
  child.stderr.on('data',inspect);
}
if(process.argv[1]===self&&process.argv[2]==='--cloud-stdio'){
  supervise(process.argv[3],process.argv[4],process.argv[5]==='fixed',process.argv[6]).catch(()=>process.exit(3));
}

export async function tunnel({port,signal,onExit,duration=defaultDuration,inviteLifetime=defaultInviteMs,fixed},launch=spawn){
  signal.throwIfAborted();
  if(fixed){
    if(!validFixedRoute(fixed)||port!==fixed.port)throw Error('invalid route');
    if(usesNgrok(fixed))return connectNgrok({origin:fixed.origin,signal,onExit,
      token:fixed.ngrokToken,legacy:fixed.legacyNgrok===true});
    if(fixed.ngrokToken||fixed.legacyNgrok)throw Error('invalid ngrok route');
    if(fixed.external)return {origin:fixed.origin,stop(){}};
  }
  return new Promise((resolve,reject)=>{
    const child=launch(process.execPath,[self,'--cloud-stdio',String(port),String(duration),
      fixed?'fixed':'quick',String(inviteLifetime)],supervisorOptions());
    const timer=setTimeout(stop,32000);
    let ready=false,stopped=false,line='';
    function stop(){
      if(stopped)return;
      stopped=true;clearTimeout(timer);
      signal.removeEventListener('abort',stop);
      child.stdin.destroy();
      if(!ready)reject(new Error('tunnel unavailable'));
    }
    function lost(){
      if(stopped)return;
      stop();
      if(ready)onExit();
    }
    signal.addEventListener('abort',stop,{once:true});
    child.once('error',lost);
    child.once('exit',lost);
    child.stdin.on('error',lost);
    child.stdout.on('data',data=>{
      if(stopped||ready)return;
      line+=data.toString();
      if(line.length>150)return stop();
      if(!line.includes('\n'))return;
      const value=line.trim();
      if(fixed?value!=='registered':!allowed.test(value))return stop();
      clearTimeout(timer);
      ready=true;
      resolve({origin:fixed?fixed.origin:value,stop});
    });
    if(fixed)child.stdin.write(fixed.token+'\n');
  });
}

// Newly published Quick Tunnel names sometimes return NXDOMAIN for a while.
// Never send an invitation merely because the connector registered.
export async function verifyOrigin(origin,path,proof,signal){
  const deadline=Date.now()+110000;
  const host=new URL(origin).hostname;
  let step=0;
  while(Date.now()<deadline&&!signal.aborted){
    try{
      if(allowed.test(origin)&&step%6!==5){
        // Avoid caching the earliest negative result in the OS resolver.
        await Promise.race([resolve4(host),wait(2200,null,{signal}).then(()=>{throw new Error('dns');})]);
      }
      const r=await fetch(origin+path,{signal:AbortSignal.any([signal,AbortSignal.timeout(4500)]),
        redirect:'error',headers:{'Cache-Control':'no-store'}});
      if(r.status===200&&r.headers.get('content-type')?.startsWith('text/plain')&&r.body){
        // A misrouted hostname can point at an arbitrary, very large document.
        let value='';
        for await(const bytes of r.body){
          value+=Buffer.from(bytes).toString('utf8');
          if(value.length>proof.length)break;
        }
        if(value===proof)return;
      }
      await r.body?.cancel().catch(()=>{});
    }catch{}
    await wait(step++<5?1400:2900,null,{signal});
  }
  throw new Error('public URL unavailable');
}

// Settings diagnostics expose exactly one random challenge. No invitation,
// call assets, microphone, QQ delivery or inference workers are involved.
export async function probeFixed(fixed,signal,{expose=tunnel,verify=verifyOrigin,progress=()=>{}}={}){
  if(!validFixedRoute(fixed))return 'invalid';
  const abort=new AbortController();
  const scope=AbortSignal.any([signal,abort.signal,AbortSignal.timeout(145000)]);
  const host=new URL(fixed.origin).host;
  const path='/check/'+randomBytes(24).toString('hex'),proof=randomBytes(24).toString('hex');
  const server=createServer({maxHeaderSize:8192,headersTimeout:8500,requestTimeout:12000},(req,res)=>{
    const ok=req.method==='GET'&&req.url===path&&req.headers.host===host&&req.headers['x-forwarded-proto']==='https';
    res.writeHead(ok?200:404,{'Content-Type':'text/plain','Cache-Control':'no-store','Connection':'close'});
    res.end(ok?proof:'');
  });
  server.maxConnections=8;
  let connection;
  try{
    scope.throwIfAborted();
    server.listen(fixed.port,'127.0.0.1');
    await once(server,'listening');
    server.on('error',()=>abort.abort());
    connection=await expose({port:fixed.port,fixed,signal:scope,onExit:()=>abort.abort()});
    if(connection.origin!==fixed.origin)throw Error('origin');
    scope.throwIfAborted();
    progress();
    await verify(fixed.origin,path,proof,scope);
    scope.throwIfAborted();
    return 'verified';
  }catch(e){
    if(signal.aborted)return 'cancelled';
    if(['EADDRINUSE','EACCES'].includes(e.code))return 'occupied';
    return connection&&!abort.signal.aborted?'route':'connector';
  }finally{
    abort.abort();
    connection?.stop();
    server.close();
    server.closeAllConnections();
  }
}
