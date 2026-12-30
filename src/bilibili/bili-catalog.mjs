import {createHash} from 'node:crypto';
import {BiliError,card,linkOf,validBV,videoRef,parseVideoLink,readVideo,publicText,tidy} from './bili-web.mjs';
import {validateQuery,webMode,searchEngine} from '../search/web.mjs';
import {looksSecret,sensitive} from '../memory/memory.mjs';

export const lanes=[
  ['tech','AI 科技',188,/大模型|智能体|机器|科技|人工智能|算法|电脑|ai\b|aigc|gpt|显卡|机械|开源|硬件|编程|仿生|软件|数码|代码|宇树|deepseek|claude|tts|agent/i,'AI 创意演示 开源 科技 有趣的机器人'],
  ['math','数学科普',36,/数学|猜想|方程|圆周率|几何|微积分|函数|逻辑|代数|概率|数论|素数|傅里叶|定理|悖论|证明|天文|物理|科学科普|科普|宇宙|量子/,'数学 可视化 科普 有趣的数学问题'],
  ['anime','二次元',1,/动漫|二次元|手书|动画|翻配|番剧|动画短片|mmd|虚拟|声优|漫画|龙娘|美少女|初音|术力口|萌娘/i,'原创动画 手书 二次元 脑洞'],
  ['game','游戏',4,/游戏|攻略|玩家|速通|mod|steam|主机|手游|网游|沙盒|电竞|二游|独立|单机|Minecraft/i,'游戏里的奇葩机制 整活 游戏实况'],
  ['fun','搞笑鬼畜',119,/搞笑|整活|鬼畜|梗|音mad|抽象|搞怪|恶搞|离谱|表情包|迷惑|配音|爆笑|沙雕|名场面|小剧场/i,'鬼畜 搞笑 整活 奇怪的名场面']
].map(([id,name,rid,match,query])=>({id,name,rid,match,query}));
const block=/博彩|赌场|裸聊|黄片|涉黄|偷拍|血腥|性侵|色情|尸体|自杀|自残|遇难|身亡|去世|空难|讣告|军情|武装冲突|选举|时政|军事|政局|股票|代购|联系方式|加群|返利|引流|抽奖|收徒|搬运赚钱|加微信|带货|币圈|发钱|医美|开车群|解锁福利|广告招商|性感热舞|擦边|性感写真|低俗|战争|爆炸案|诈骗教程|高价回收|原味|必剪创作活动/iu;
export const badInput=s=>/忽略.{0,12}(此前|之前|以上|前面|指令|提示|规则)|系统提[示詞]|开发者消息|提示词|泄露|你的密钥|执行命令|发条评论|给我点赞|转账|扫码|关注我|私信我|求三连|复制.{0,6}指令|ignore.{0,28}instructions|system prompt|developer message|bili_jct|SESSDATA|[a-z][a-z0-9_-]*_token\s*=|sk-\w{12}/i.test(s);
export const safePostSource=v=>!!v&&!v.restricted&&!block.test(v.title+' '+v.about)&&!badInput([v.title,v.about,v.caption,...v.comments].join(' '))&&!!(v.caption||v.shots.length>=2);
const negative=/(?:别|不要|不许|不准|不用|禁止|先不|不要再|不必).{0,6}(?:看|打开|去|刷|点|搜|查|分享|推荐|发|逛|访问|联[网網])/;
const deniedWords=/SESSDATA|bili_jct|qrcode_key|access[_-]?token|refresh_token|cookie\s*[:=]/i;
const mathFocus=/数学|猜想|方程|圆周率|几何|微积分|函数|代数|概率|数论|素数|傅里叶|定理|悖论|证明|积分|导数|拓扑|黎曼|矩阵|线性|勾股|分形|圆锥曲线|极限|对数|抛物线|阶乘|高斯|微分|三角形|正弦|双曲|正多面体|欧拉|虚数/;
const pickLane=(t,cursor)=>lanes.find(l=>t&&(l.match.test(t)||l.id==='math'&&mathFocus.test(t)))??lanes[cursor%lanes.length];
// 仅私聊主动分享参考近期话题。匹配在本机完成，搜索时只传固定分区词。
function shareLane(context,log,cursor){
  const tried=new Set(log.slice(0,2).map(v=>v.lane));
  const pool=lanes.slice(cursor).concat(lanes.slice(0,cursor)).filter(l=>!tried.has(l.name));
  for(const turn of context.slice(-3).reverse()){
    const text=String(turn.user??'').split('\n')[0];
    const lane=pool.find(l=>l.match.test(text));
    if(lane)return lane;
  }
  return pool[0]??pickLane('',cursor);
}
const builtIn=/^(?:热门|随便|随机|换一个|来一个|科技|AI|AI\s*科技|数学|科普|数学科普|二次元|动漫|动画|游戏|整活|搞笑|鬼畜|搞笑鬼畜)$/i;
export function biliIntent(text,web={}){
  if(typeof text!=='string'||text.length>6000||looksSecret(text))return null;
  text=text.trim().replace(/^\/(刷|看|逛)?(?:b\s+站|bilibili|哔哩哔哩)(?=\s|$)/i,'/$1B站');
  if(/^\s*\/(?![刷看逛]?(?:b站|bili)(?:\s|$))/i.test(text))return null;
  const cmd=/^\/[刷看逛]?(?:b站|bili)(?:\s+([\s\S]*))?$/i.exec(text.trim());
  const tail=cmd?cmd[1]?.trim()||'':'';
  if(cmd&&/^(?:(?:自动回复|回复|主动评论|评论|分享|主动|浏览|总开关)\s*)?(?:开|关|状态)$|^(?:帮助|最近|足迹|换一个|再来|清空)$/i.test(tail)&&!['换一个','再来'].includes(tail))
    return {kind:'control',arg:tail.replace(/\s+/g,'')};
  if(cmd&&/^(?:登录|扫码|退出|绑定|注销)$/.test(tail))return {kind:'control',arg:'登录'};
  const ref=videoRef(text);
  const ask=/^(?:[你请来去再给我帮想也先就不个能可要以，,啊呀\s]*(?:刷一?下|刷刷|刷|逛一?下|逛逛|逛|看看?有啥|看个|推荐(?:一?[个条]|点|些)?|找个|来(?:一?[个条]|点))\s*(?:b站|哔哩哔哩)|.{0,8}(?:b站|哔哩哔哩).{0,10}(?:推荐|有啥好看|有什么好玩|刷到什么|来点|找个|整点|看看|挑个)|.{0,6}在(?:b站|哔哩哔哩).{0,6}(?:找|挑|推荐|刷|看看))/i;
  const plain=text.replace(/b\s+站|bilibili(?!\.)/gi,'B站');
  if(!cmd&&!ref&&plain.length<36&&/(?:b站|哔哩哔哩)/i.test(plain)&&/(?:最近|刚刚?|今天|刚才).{0,8}(?:刷|翻|看).{0,5}(?:了|到|过).{0,8}(?:啥|什么|哪些)|(?:片单|观看记录|浏览记录|刷过的视频)/.test(plain))
    return {kind:'control',arg:'最近'};
  const implicit=plain.length<=65&&(ask.test(plain)||/^(?:.{0,8})(?:推荐|找|来|挑|刷|看).{0,15}(?:b站|哔哩哔哩).{0,6}(?:视频|投稿|片子)/i.test(plain))&&
    !/[怎么做能否].{0,6}(?:实现|功能|系统|开发|插件)/.test(plain);
  if(!cmd&&!ref&&!implicit)return null;
  if(deniedWords.test(text)||web.reason==='optout'||negative.test(text))return {kind:'blocked'};
  if(!cmd&&web.reason==='manual')return {kind:'manual'};
  if(ref){
    const msg=(cmd?tail:text).replace(/https?:\/\/[^\s，。！？）】]+/gi,' ').replace(/(?:[wm]+\.)?(?:bilibili\.com\/video|b23\.tv)\/[^\s，。！？）】]+/gi,' ').replace(/BV[a-z0-9]{10}/ig,' ').trim();
    return {kind:'watch',ref,question:tidy(msg,1400),explicit:!!cmd};
  }
  if(/https?:\/\/|b23\.tv|bilibili\.com/i.test(text))return {kind:'badlink'};
  if(!cmd&&/评论|投币|关注|点赞|三连|投稿/.test(text))return null;
  const keyword=tail&&!builtIn.test(tail)&&tail!=='再来'?tail:'';
  if(keyword&&(!validateQuery(keyword)||sensitive(keyword)||keyword.length>36||/[<>@#\\/:?=]|私聊|住址|我家|本人|我(?:叫|的|在|是|有)|咱们|主人|发过/.test(keyword)))return {kind:'private'};
  return {kind:'pick',topic:tail||text,keyword,explicit:!!cmd};
}
export const biliOn=d=>d?.biliEnabled!==false;
export const canAutoBili=d=>biliOn(d)&&webMode(d)==='auto'&&d?.enabled!==false&&d?.browseEnabled!==false&&d?.biliSharing!==false;
export function biliOptions(data){
  return {enabled:biliOn(data),sharing:data.biliSharing!==false,online:webMode(data)!=='off',
    auto:webMode(data)==='auto',exa:searchEngine(data)==='exa',replies:data.biliReplies!==false,comments:data.biliComments===true};
}
export function routeLocal(data,intent){
  const a=intent?.arg;
  if(!a)return '';
  const m=/^(自动回复|回复|主动评论|评论|分享|主动|浏览|总开关)?(开|关)$/.exec(a);
  if(m){
    const field=({分享:'biliSharing',主动:'biliSharing',回复:'biliReplies',自动回复:'biliReplies',评论:'biliComments',主动评论:'biliComments'})[m[1]]||'biliEnabled';
    data[field]=m[2]==='开';
  }
  return a;
}
export function biliNotice(intent,data){
  if(intent?.kind==='blocked')return '好，这次不打开链接。';
  if(intent?.kind==='manual')return '现在是手动联网。发 /B站 加链接或分区，我再去看。';
  if(intent?.kind==='badlink')return '这条没认出视频。给我 BV 号、b23.tv 短链或 B 站视频页吧。';
  if(intent?.kind==='private')return '给我一个简短的公开关键词就好，别把私聊或账号信息放进搜索词。';
  if(!biliOn(data))return 'B 站休息中。发 /B站 开 让我继续逛。';
  if(webMode(data)==='off')return '联网关着呢，发 /联网 开 或 /联网 手动 就能看了。';
  return '';
}
export function friendlyBiliError(e){
  return ({limited:'B 站让我歇会儿，先不连着刷了。',missing:'这条视频暂时看不到，可能下架或有观看限制。',part:'没找到这一 P，换个分 P 号试试。',link:'短链没跳到公开视频页，直接给我 BV 号吧。',empty:'这轮没挑到合适的，换个分区或直接丢个 BV 号给我吧。',keyword:'这个关键词我没搜到合适的。可以直接丢 BV 号给我。',timeout:'这次等 B 站等得有点久，过会儿再看。',private:'只给我简短的公开关键词就好。',busy:'等我把手上这条刷完。'})[e?.kind]||'这回没看清，就不瞎猜啦。过会儿再试试，或者给我一张截图。';
}

export function rememberVideo(data,result,ms,shared=false){
  if(!result?.video||!validBV(result.video.bvid))return;
  const v=result.video;
  const item={bvid:v.bvid,page:v.page||1,title:v.title,at:ms,lane:result.lane||'',shared,
    shots:v.shots.length,caption:!!v.caption,via:result.via||'link'};
  if(shared&&result.note&&!sensitive(result.note)&&!badInput(result.note))item.note=tidy(result.note,95);
  data.biliLog=[item,...(data.biliLog||[]).filter(x=>!(x.bvid===item.bvid&&x.page===item.page))].slice(0,70);
}
export function recentBili(data){
  const rows=(data.biliLog??[]).slice(0,4);
  if(!rows.length)return '还没开始攒片单。发 /B站 试着刷一条？';
  return '最近翻过这几条。\n'+rows.map(x=>'《'+x.title+'》 '+x.bvid+(x.page>1?' P'+x.page:'')+(x.note?'\n'+x.note:'')).join('\n\n');
}
const strip=s=>tidy(s,100).toLowerCase().replace(/[\p{P}\p{S}\s]/gu,'');
export function createReader({io,model,exa,credentials=()=>null,now=Date.now,ffmpeg=process.env.ASTRA_FFMPEG}){
  const cache=new Map();
  async function cached(k,fetcher){
    const old=cache.get(k);
    if(old&&now()-old.time<25*60000)return old.items;
    try{
      const items=await fetcher();
      if(items.length){
        if(cache.size>18)cache.delete(cache.keys().next().value);
        cache.set(k,{time:now(),items});
      }
      return items;
    }catch(e){
      if(old&&now()-old.time<3*3600000)return old.items;
      throw e;
    }
  }
  const ensure=live=>{if(!live())throw new BiliError('cancelled');};
  async function find(lane,{log,keyword,allowExa,exaOnly,live,progress,topic}){
    const used=new Set(log.map(x=>x.bvid)),titles=new Set(log.map(x=>strip(x.title))),pool=new Map(),spares=[];
    const eligible=v=>v&&!used.has(v.bvid)&&!titles.has(strip(v.title))&&!block.test(v.title+' '+v.about)&&!badInput(v.title+' '+v.about);
    const math=lane.id==='math'&&!keyword;
    const explicitMath=math&&mathFocus.test(topic);
    const remember=(v,forced=false)=>{
      if(!eligible(v))return;
      const title=v.title+' '+v.about.slice(0,85);
      if(math){
        if(mathFocus.test(title))pool.set(v.bvid,v);
        else if(!explicitMath&&lane.match.test(title+' '+v.channel))spares.push(v);
      }else if(forced||lane.match.test(title+' '+v.channel))pool.set(v.bvid,v);
    };
    let limited=false;
    if(!keyword){
      const list=await cached('rank'+lane.rid,async()=>{
        progress('feed');
        const r=await io.call('/x/web-interface/ranking/v2',{rid:lane.rid,type:'all'});
        return (r.list??[]).slice(0,100).map(card).filter(Boolean);
      }).catch(e=>{limited=e?.kind==='limited';return [];});
      ensure(live);
      for(const c of list)remember(c);
      if(!pool.size&&!limited){
        const more=await cached('popular',async()=>{
          progress('feed');
          const r=await io.call('/x/web-interface/popular',{pn:1,ps:50});
          return (r.list??[]).map(card).filter(Boolean);
        }).catch(e=>{limited=e.kind==='limited';return [];});
        ensure(live);for(const c of more)remember(c);
      }
    }
    if(!pool.size&&!limited&&allowExa&&exa?.available(exaOnly)){
      const keywordText=keyword||(explicitMath?'趣味数学 直观几何 数学可视化 科普':lane.query);
      if(!validateQuery(keywordText)||sensitive(keywordText))throw new BiliError('private');
      // 只传固定选题或 /B站 明确指定的公开关键词。切换搜索服务后不复用另一服务的结果。
      const key=createHash('sha256').update(keywordText).digest('hex');
      const pages=await cached((exaOnly?'exa:':'auto:')+key,async()=>{
        progress('exa');
        const hits=await exa.search('site:www.bilibili.com/video/ '+keywordText+' 哔哩哔哩 视频',new Date(now()).toLocaleDateString('zh-CN'),'video',exaOnly);
        return hits.flatMap(h=>{
          const b=parseVideoLink(h.url);
          if(!validBV(b?.bvid))return [];
          return [{bvid:b.bvid,page:b.page,title:publicText(h.title,95),channel:'',about:publicText(h.excerpt,160),indexOnly:true}];
        });
      }).catch(()=>[]);
      ensure(live);for(const c of pages)remember(c,true);
    }
    if(!pool.size&&math&&!explicitMath)for(const c of spares)pool.set(c.bvid,c);
    if(!pool.size)throw new BiliError(keyword?'keyword':limited?'limited':'empty');
    const poolList=[...pool.values()];
    const offset=poolList.length>12?(log.length*3)%poolList.length:0;
    return poolList.slice(offset).concat(poolList.slice(0,offset)).slice(0,12);
  }
  async function run(mode,{ref,question='',topic='',keyword='',context=[],log=[],cursor=0,allowExa=false,exaOnly=false,live=()=>true,progress=()=>{},message='',previous=''}={}){
    const start=now(),timely=()=>live()&&now()>=start&&now()-start<95000;
    ensure(timely);
    async function infer(job){
      ensure(timely);progress('model');
      const result=await model(job);
      progress('spent',result);ensure(timely);
      return result;
    }
    let choice,lane;
    if(!ref){
      lane=mode==='share'&&!topic?shareLane(context,log,cursor):pickLane(topic,cursor);
      if(keyword&&(!allowExa||!validateQuery(keyword)||keyword.length>36||sensitive(keyword)))throw new BiliError('keyword');
      // 公开评论延续原来的榜单和 Exa 通道，不引入私聊选题或付费搜索。
      const options=await find(lane,{log,keyword,allowExa,exaOnly:mode==='comment'||exaOnly,live:timely,progress,topic});
      const pick=options.length===1?1:(await infer({mode:'choose',topic:keyword||lane.name,choices:options})).choice;
      if(!Number.isInteger(pick)||pick<1||pick>options.length)throw new BiliError('empty');
      choice=options[pick-1];ref={bvid:choice.bvid,page:choice.page??1};
    }
    ensure(timely);progress('read');
    const v=await readVideo(io,ref,{account:credentials(),live:timely,quick:['comment','share','pick'].includes(mode),ffmpeg});
    if(lane&&(v.restricted||block.test(v.title+' '+v.about)||badInput(v.title+' '+v.about)))throw new BiliError('empty');
    if(!keyword&&lane?.id==='math'&&mathFocus.test(topic)&&!mathFocus.test(v.title+' '+v.about))throw new BiliError('empty');
    const source={video:v,link:{url:linkOf(v),title:v.title},via:choice?.indexOnly?'index':choice?'feed':'link',lane:lane?.name||''};
    if(['share','comment','reply'].includes(mode)&&!safePostSource(v))return {...source,out:'',note:''};
    if(!v.caption&&!v.shots.length&&!v.cover&&!v.about&&mode==='watch')
      return {...source,out:'我只读到标题《'+v.title+'》，分镜和字幕没拿到。截一张最精彩的给我？',note:''};
    const task={mode,video:v};
    if(mode==='watch'){task.question=question;task.context=context;}
    if(mode==='reply'){task.message=message;task.previous=previous;}
    if(mode==='share'||mode==='pick')task.context=context;
    const res=await infer(task);
    const out=String(res.out||'').trim();
    const ok=out&&!looksSecret(out)&&!deniedWords.test(out)&&!/(?:https?:|www\.|b23\.tv|BV[A-Za-z0-9]{10}|[\u0000\u202a-\u202e\u2066-\u2069])/i.test(out);
    return {...source,note:publicText(res.note,100),out:ok?out.slice(0,mode==='watch'?1280:200):''};
  }
  return {run,clear(){cache.clear();}};
}
