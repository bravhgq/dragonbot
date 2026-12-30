import http from 'node:http';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {setTimeout as wait} from 'node:timers/promises';
import {tunnel,verifyOrigin,tunnelLifetime} from './live-tunnel.mjs';
import {longestDuration,maxInviteMs} from './call-options.mjs';

// 同一伙伴可连续使用已验证的线路。每次只借出一个请求处理器，
// 挂断后立即清除处理器并断开旧连接。空闲入口不提供通话页。
export function quickStandby({expose=tunnel,verify=verifyOrigin,report=()=>{},now=Date.now,
  renewAfter=20*3600000,retryAfter=60000}={}){
  const ttl=tunnelLifetime(longestDuration,maxInviteMs);
  let enabled=false,slot,next,retry;
  const owned=s=>s===slot||s===next;
  function close(s){
    if(!s||s.abort.signal.aborted)return;
    clearTimeout(s.timer);
    s.abort.abort();
    s.link?.stop();
    s.server.close();
    s.server.closeAllConnections();
    s.resolve(false);
  }
  function schedule(){
    clearTimeout(retry);
    if(enabled)retry=setTimeout(()=>{retry=null;start();},retryAfter).unref();
  }
  function fail(s,notify=true){
    if(!owned(s))return;
    const exit=s.lease?.onExit;
    if(s===next)next=null;
    else{
      slot=next;next=null;
      report(!enabled?'off':slot?.ready?'ready':slot?'dns':'retry');
    }
    close(s);
    if(!slot||slot.renew)schedule();
    if(notify)exit?.();
  }
  function promote(){
    if(!next?.ready||slot?.lease)return;
    const old=slot;
    slot=next;next=null;
    close(old);
    report('ready');
  }
  function start(){
    if(!enabled||next||retry||(slot&&!slot.renew))return;
    const abort=new AbortController(),{signal}=abort;
    const path='/check/'+randomBytes(24).toString('hex'),proof=randomBytes(24).toString('hex');
    const server=http.createServer({maxHeaderSize:8192,headersTimeout:8500,requestTimeout:12000,keepAliveTimeout:3500});
    const s={server,abort,born:now(),...Promise.withResolvers()};
    if(slot)next=s;
    else{slot=s;report('opening');}
    server.maxConnections=32;
    server.setTimeout(30000,socket=>socket.destroy());
    server.on('request',(req,res)=>{
      if(s.lease)return s.lease.handle(req,res);
      const ok=!s.ready&&s.host&&req.headers.host===s.host&&req.headers['x-forwarded-proto']==='https'&&req.method==='GET'&&req.url===path;
      res.writeHead(ok?200:404,{'Cache-Control':'no-store','Content-Type':'text/plain','Connection':'close'});
      res.end(ok?proof:'');
    });
    server.on('error',()=>fail(s));
    s.timer=setTimeout(()=>fail(s),30*60000).unref();
    void (async()=>{
      server.listen(0,'127.0.0.1');
      await once(server,'listening',{signal});
      const link=await expose({port:server.address().port,signal,duration:longestDuration,
        inviteLifetime:maxInviteMs,onExit:()=>fail(s)});
      if(!owned(s)){link.stop();return;}
      s.link=link;
      s.host=new URL(link.origin).host;
      if(s===slot)report('dns');
      while(!signal.aborted){
        try{
          await verify(link.origin,path,proof,AbortSignal.any([signal,AbortSignal.timeout(30000)]));
        }catch{
          await wait(s.waiting?1000:17000,null,{signal});
          continue;
        }
        if(!owned(s))return;
        clearTimeout(s.timer);
        s.ready=true;
        s.resolve(true);
        // 监管进程有存活上限。先验证接替线路，挂断后才交换，避免定时打断正在进行的通话。
        s.timer=setTimeout(()=>{s.renew=true;start();},renewAfter).unref();
        if(s===slot)report('ready');
        else promote();
        return;
      }
    })().catch(()=>fail(s));
  }
  function set(active){
    enabled=!!active;
    if(enabled){start();return;}
    clearTimeout(retry);retry=null;
    const other=next;next=null;
    close(other);
    if(!slot?.lease){
      const old=slot;slot=null;
      close(old);
      report('off');
    }
  }
  async function take({signal,duration,inviteLifetime,onExit,handle}){
    const s=slot;
    if(!enabled||!s)return null;
    if(s.lease||s.waiting||typeof handle!=='function')throw Error('tunnel busy');
    if(!s.ready){
      s.waiting=true;
      const done=new AbortController();
      try{
        const ok=await Promise.race([s.promise,wait(105000,false,{signal:AbortSignal.any([signal,done.signal])})]);
        if(!ok)throw Error('tunnel pending');
      }finally{done.abort();s.waiting=false;}
    }
    signal.throwIfAborted();
    if(!enabled||s!==slot||s.lease||!s.ready||!s.server.listening)throw Error('tunnel unavailable');
    // 不足以覆盖整段通话的超长邀请交给原有独立连接器。
    if(now()-s.born+duration+inviteLifetime+240000>=ttl)return null;
    s.server.closeAllConnections();
    const lease=s.lease={handle,onExit};
    function stop(){
      signal.removeEventListener('abort',stop);
      if(s.lease!==lease)return;
      s.lease=null;
      if(s!==slot)return;
      s.server.closeAllConnections();
      if(!enabled){set(false);return;}
      if(next?.ready)promote();
      else report('ready');
    }
    signal.addEventListener('abort',stop,{once:true});
    report('in-use');
    return {server:s.server,transport:{origin:s.link.origin,stop,
      invalidate(){if(s.lease===lease)fail(s,false);}}};
  }
  return {set,take};
}
