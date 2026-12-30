import {mkdirSync,readFileSync,renameSync,unlinkSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';

// 用本机日历日，和主动私聊的重置时点一致。
function day(ms){
  const d=new Date(ms);
  return d.getFullYear()*10000+(d.getMonth()+1)*100+d.getDate();
}

// 同一台电脑上的各角色分进程运行。发请求前先占一次额度，明确未计费才归还。
// 进程中途退出时保守地保留占用，避免连续重启导致超支。磁盘只存日期和次数。
export function searchBudget(folder,limit,now){
  const file=folder&&join(folder,'search-budget.json');
  let memory;
  function read(today){
    let data=memory;
    if(file)try{data=JSON.parse(readFileSync(file,'utf8'));}
    catch(e){if(e.code==='ENOENT')return 0;throw e;}
    if(!file&&!data)return 0;
    if(!Number.isSafeInteger(data?.day)||data.day>today||!Number.isSafeInteger(data.used)||data.used<0)
      throw Error('search budget');
    return data.day===today?data.used:0;
  }
  function usage(){
    try{return {used:read(day(now())),limit};}
    catch{return {used:limit,limit,unavailable:true};}
  }
  function change(today,delta){
    const temp=file&&file+'.'+today+'.tmp';
    let locked=false;
    try{
      if(file){
        mkdirSync(folder,{recursive:true});
        // 独占临时文件也是跨进程锁。文件冲突、计数损坏或不能写入时停用付费请求。
        writeFileSync(temp,'',{flag:'wx',mode:0o600});
        locked=true;
      }
      const used=read(today)+delta;
      if(used<0||used>limit)return false;
      const data={day:today,used};
      if(file){
        writeFileSync(temp,JSON.stringify(data),{flush:true});
        renameSync(temp,file);
        locked=false;
      }else memory=data;
      return true;
    }catch{return false;}
    finally{if(locked)try{unlinkSync(temp);}catch{}}
  }
  function reserve(){
    const today=day(now());
    if(!change(today,1))return null;
    return ()=>{if(day(now())===today)change(today,-1);};
  }
  return {reserve,usage};
}
