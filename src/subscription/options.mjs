import {readFileSync,statSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';

// The app-server advertises effort choices. Some versions expose window
// sizes only in the local model catalog. Never open auth.json or config.toml.
export const subscriptionEfforts=['none','minimal','low','medium','high','xhigh','max','ultra','persistent'];
export const apiEfforts=['','none','minimal','low','medium','high','xhigh','max'];
export const validWindow=n=>Number.isSafeInteger(n)&&n>=8192&&n<=2_000_000;
export function readModelCatalog(file=join(homedir(),'.codex','models_cache.json'),{visibleText=false}={}){
  const result=new Map();
  try{
    const stat=statSync(file);
    if(!stat.isFile()||stat.size>16*1024*1024)return result;
    const {models}=JSON.parse(readFileSync(file,'utf8'));
    if(Array.isArray(models))for(const model of models){
      if(typeof model?.slug!=='string')continue;
      if(visibleText&&(model.visibility!=='list'||model.hidden||
        !Array.isArray(model.input_modalities)||!model.input_modalities.includes('text')))continue;
      result.set(model.slug,{
        window:model.context_window,maxWindow:model.max_context_window,
        efforts:effortList(model.supported_reasoning_levels)
      });
    }
  }catch{} // Offline, new install, or a catalog currently being refreshed.
  return result;
}

function effortList(rows){
  if(!Array.isArray(rows))return [];
  const values=rows.map(row=>row?.reasoningEffort??row?.effort??row);
  return subscriptionEfforts.filter(e=>values.includes(e));
}
function knownWindow(id){
  if(/^gpt-(6\.2-sol|6\.1-(terra|sol))$/.test(id))return 500000;
  if(/^gpt-(6\.(3|2)-astra|6-(astra|sol|luna)|5\.6-luna)$/.test(id))return 272000;
}
export function subscriptionOptions(id,row={},cached={},configuredWindow){
  const known=knownWindow(id);
  const normal=[row.contextWindow,row.context_window,cached.window,known].find(validWindow);
  const maxWindow=[row.maxContextWindow,row.max_context_window,cached.maxWindow,known?872000:undefined,normal].find(validWindow);
  const requested=validWindow(configuredWindow)?configuredWindow:normal;
  const window=requested?Math.min(requested,maxWindow??requested):32768;
  const levels=effortList(row.supportedReasoningEfforts);
  const efforts=levels.length?levels:cached.efforts;
  return {window,maxWindow:maxWindow??(requested||2000000),...(!requested?{estimated:true}:{}),
    ...(efforts?.length?{efforts}:{})};
}

// A small manual budget trims the local history only. Expanding past the
// default also needs an override on the ephemeral QQ thread, never on voice.
export function subscriptionBudget(profile,catalog){
  const id=profile.subscriptionChatModel||catalog?.defaultModel||'';
  const choice=catalog?.models?.find(item=>item.id===id)??subscriptionOptions(id);
  const window=Math.min(profile.subscriptionWindow||choice.window,choice.maxWindow);
  const override=window>choice.window&&!choice.estimated?window:0;
  return {window,override};
}
