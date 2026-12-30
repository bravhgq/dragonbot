import {execFile} from 'node:child_process';
import {isIPv4,isIPv6} from 'node:net';
import {join} from 'node:path';
import {promisify} from 'node:util';
import {looksSecret} from '../memory/guards.mjs';

const invalid=()=>{throw Error('invalid proxy');};
function endpoint(value){
  // Check the original authority before URL parsing can discard a default
  // port, normalize a path or include the entire input in an exception.
  if(typeof value!=='string'||value.length>300||/[\x00-\x1f\x7f]/.test(value)||looksSecret(value))invalid();
  const m=/^(?:(https?):\/\/)?(\[[0-9a-f:.]+\]|[a-z0-9.-]+):([0-9]{1,5})$/i.exec(value.trim());
  if(!m||+m[3]<1||+m[3]>65535)invalid();
  const host=m[2].toLowerCase();
  if(host.startsWith('[')){
    if(!isIPv6(host.slice(1,-1)))invalid();
  }else if(!isIPv4(host)){
    if(host.length>253||host.split('.').some(s=>!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(s))||
      /(?:^|\.)(?:[0-9]+|0x[0-9a-f]+)$/.test(host))invalid();
  }
  return (m[1]||'http').toLowerCase()+'://'+host+':'+Number(m[3]);
}
export const defaultServices=Object.freeze({subscription:true,api:true,deepseek:false,custom:false});
export function normalizeProxy(input={mode:'auto'}){
  if(!input||typeof input!=='object'||Array.isArray(input)||!Object.hasOwn(input,'mode')||
    !['auto','manual','off'].includes(input.mode)||Object.keys(input).some(k=>!['mode','address','services','strictSubscription'].includes(k))||
    (input.mode==='manual'&&!Object.hasOwn(input,'address'))||
    (Object.hasOwn(input,'address')&&typeof input.address!=='string'))invalid();
  const result={mode:input.mode,address:input.mode==='manual'?endpoint(input.address):''};
  if(Object.hasOwn(input,'strictSubscription')){
    if(typeof input.strictSubscription!=='boolean')invalid();
    result.strictSubscription=input.strictSubscription;
  }
  // Older settings had only mode and address. Never infer an opt-in for
  // local models, DeepSeek or providers using a compatible API.
  if(Object.hasOwn(input,'services')){
    const {services}=input;
    if(!services||typeof services!=='object'||Array.isArray(services)||
      Object.keys(services).some(key=>!Object.hasOwn(defaultServices,key))||
      Object.keys(defaultServices).some(key=>!Object.hasOwn(services,key)||typeof services[key]!=='boolean'))invalid();
    result.services={...services};
  }
  return result;
}

async function windowsSettings(){
  const root=process.env.SystemRoot||'C:\\Windows';
  const exe=join(root,'System32','WindowsPowerShell','v1.0','powershell.exe');
  // Read only HKCU's proxy settings. Never fetch a PAC file, run discovery,
  // return its URL or give the subprocess any of the caller's credentials.
  const script="$ErrorActionPreference='Stop';[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);"+
    "$k=[Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings');"+
    "@{ProxyEnable=$k.GetValue('ProxyEnable',0);ProxyServer=$k.GetValue('ProxyServer','');"+
    "ProxyOverride=$k.GetValue('ProxyOverride','');AutoConfigURL=[bool]$k.GetValue('AutoConfigURL');"+
    "AutoDetect=[bool]$k.GetValue('AutoDetect')}|ConvertTo-Json -Compress";
  const {stdout}=await promisify(execFile)(exe,['-NoProfile','-NonInteractive','-Command',script],
    {env:{SystemRoot:root,WINDIR:root},timeout:1800,windowsHide:true,maxBuffer:32768});
  return JSON.parse(stdout);
}

// NO_PROXY has no exact equivalent for <local> (all single-label names)
// or arbitrary Windows globs. Always exclude loopback, and translate only
// simple host/domain rules and private network prefixes.
function bypassList(value=''){
  const result=[];
  for(const raw of value.split(';')){
    const s=raw.trim().toLowerCase();
    if(!s||s==='<local>')continue;
    if(/^\d+(?:\.\d+){0,2}(?:\.\*){1,3}$/.test(s)){
      const parts=s.split('.*',1)[0].split('.');
      const ip=parts.concat('0','0','0').slice(0,4).join('.');
      if(s.split('.').length<=4&&isIPv4(ip))result.push(ip+'/'+(parts.length*8));
    }else if(s==='*'||isIPv6(s)||/^(?:\*\.)?[a-z0-9.-]+(?::\d+)?$/.test(s)){
      result.push(s.replace(/^\*\./,'.'));
    }
  }
  return result;
}
function fixedProxy({ProxyEnable,ProxyServer,ProxyOverride,AutoConfigURL,AutoDetect}){
  if(AutoConfigURL)invalid();
  if(!ProxyEnable)return {source:AutoDetect?'unsupported':'direct'};
  const vars={};
  if(!ProxyServer.includes('=')){
    vars.HTTP_PROXY=vars.HTTPS_PROXY=vars.ALL_PROXY=endpoint(ProxyServer);
  }else{
    for(const item of ProxyServer.split(';')){
      if(!item.trim())continue;
      const m=/^(http|https|ftp|socks)\s*=\s*(.+)$/i.exec(item.trim());
      if(!m)invalid();
      if(/^(ftp|socks)$/i.test(m[1]))continue;
      const key=m[1].toUpperCase()+'_PROXY';
      if(vars[key])invalid();
      vars[key]=endpoint(m[2]);
    }
    if(!vars.HTTP_PROXY&&!vars.HTTPS_PROXY)invalid();
  }
  return {source:'system',vars,bypass:bypassList(ProxyOverride)};
}
// Merge simultaneous calls and reuse only the parsed result briefly. Each
// new bridge starts fresh and settings changes do not require a PC restart.
const cache=new WeakMap();
function detected(read){
  let entry=cache.get(read);
  if(!entry||Date.now()>=entry.until){
    const result=Promise.resolve().then(read).then(fixedProxy).catch(()=>({source:'unsupported'}));
    cache.set(read,entry={until:Date.now()+8000,result});
  }
  return entry.result;
}
const localOnly=['localhost','127.0.0.1','::1','[::1]','127.0.0.0/8'];
export async function resolveProxy(proxy,env,{platform=process.platform,readSystem=windowsSettings}={},service){
  const {mode,address,services=defaultServices,strictSubscription}=normalizeProxy(proxy);
  const strict=service==='subscription'&&strictSubscription===true;
  const disabled=mode==='off'||(service!==undefined&&services[service]!==true);
  const child={...env},vars={},bypass=new Set(localOnly);
  for(const [key,value] of Object.entries(env)){
    if(!/^(?:https?|all|no)_proxy$/i.test(key))continue;
    delete child[key];
    if(mode!=='auto'||typeof value!=='string'||!value.trim())continue;
    const name=key.toUpperCase();
    if(name==='NO_PROXY'){
      for(const item of value.split(',').map(s=>s.trim()))if(item)bypass.add(item);
    }else vars[name]=value;
  }
  if(disabled)return strict?{source:'off',blocked:true}:{env:{...child,NO_PROXY:'*'},source:'off'};
  let source='direct';
  if(mode==='manual'){
    vars.HTTP_PROXY=vars.HTTPS_PROXY=vars.ALL_PROXY=address;
    source='manual';
  }else if(Object.keys(vars).length)source='env';
  else if(platform==='win32'){
    const system=await detected(readSystem);
    source=system.source;
    Object.assign(vars,system.vars);
    for(const item of system.bypass||[])bypass.add(item);
  }
  if(strict){
    // 订阅需要同时覆盖 HTTPS 和 WebSocket。禁止环境变量或系统例外将远端服务改为直连。
    const raw=vars.HTTPS_PROXY||vars.ALL_PROXY||(source==='env'&&vars.HTTP_PROXY);
    let uri;
    try{uri=endpoint(raw?.trim().replace(/\/$/,''));}
    catch{return {source,blocked:true};}
    return {source,strict:true,env:{...child,HTTP_PROXY:uri,HTTPS_PROXY:uri,ALL_PROXY:uri,NO_PROXY:localOnly.join(',')}};
  }
  return {env:{...child,...vars,NO_PROXY:bypass.has('*')?'*':[...bypass].join(',')},source};
}
