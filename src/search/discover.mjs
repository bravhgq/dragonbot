import {createHash} from 'node:crypto';
import {publicURL} from './web.mjs';

// Private planning can point at one entry, never write the query. Even the
// recent-interest matches below only choose public, prewritten topics.
const subjects=[
  ['ai','AI 研究里的新鲜事',/人工智能|\bAI\b|模型|GPT|推理|大语言/i,'近期 AI 研究中有趣而反直觉的一个实验结果，原论文或作者演示'],
  ['agent','智能体与开源项目',/agent|智能体|openclaw|养虾|astrbot|机器人/i,'最近开源 AI 智能体或聊天机器人项目的一项有趣玩法，项目官方更新'],
  ['dev','编程与开发者趣闻',/代码|编程|写程序|开发|codex|后端|bug|github/i,'最近开发者社区一个巧妙的开源小项目或古怪的软件 bug，项目原文'],
  ['math','数学新进展',/猜想|数学|方程|黎曼|千禧年|\bNS\b|证明/i,'近期数学研究中一项出人意料的进展，学术机构原始消息，分清预印本与已确认结果'],
  ['meme','新梗和网络考古',/梗|meme|段子|整活|表情包/i,'近期中文互联网一个有趣且有明确来历的新梗或老梗翻红，公开出处'],
  ['tech','技术和硬件的新玩法',/科技|技术|显卡|硬件|芯片|VR|\bAR\b|眼镜/i,'最近一项有意思的消费电子或显示技术新玩法，研究者或产品官方实机演示'],
  ['brain','脑机接口与科幻成真',/脑机|头显|大脑|神经|neuralink/i,'近期人机交互或脑机接口的一个新研究演示，研究机构原始资料，区分演示和设想'],
  ['space','天文台的新发现',/天文|星星|星系|宇宙|望远镜|行星|黑洞|太空/,'最近天文台或航天机构发布的一件反直觉的天文发现或一张有故事的太空照片，官方原文'],
  ['scifi','科幻与奇妙设定',/科幻|小说|赛博|星际|电影|三体/,'科幻小说或电影中一个令人意外的设定来源，作者或制作团队访谈原文'],
  ['game','游戏里的怪机制',/游戏|玩家|steam|mod|手游|独游|王国风云/i,'最近一款游戏中引发趣事的机制或开发者彩蛋，官方更新或开发日志原文'],
  ['art','动画和画面背后的技术',/动画|画画|图像|视频|comfyui|渲染|建模/i,'最近一项有趣的动画、实时渲染或生成视频制作技巧，作者公开演示'],
  ['odd','奇奇怪怪的冷知识',/冷知识|生物|动物|自然|有趣|离谱|奇怪/,'一个有具体证据且反直觉的动物行为或自然现象，博物馆或大学科普原文'],
  ['sound','声音和语音技术',/音效|语音|配音|识别|音色|音频|\b(?:asr|tts)\b/i,'语音合成 情感表达 最新研究 可试听样例 项目主页'],
  ['robot','机器人实机演示',/机器人|仿生|人形|机械臂|四足|机器狗|具身/,'机器人 灵巧操作 最新实机演示 研究团队项目主页'],
  ['anime','动画幕后访谈',/动画|动漫|番剧|声优|二次元|作画|分镜/,'动画制作 分镜设计 幕后故事 导演或原画师访谈'],
  ['tools','独立开发的小工具',/小工具|效率|插件|开源|桌面应用|自动化/,'开源 创意桌面小工具 新功能 演示 作者项目主页']
].map(([id,label,match,query])=>({id,label,match,query}));

export function browseTopics(data,turns,ms){
  const recent=turns.slice(-10).reverse().map(t=>t.user.replace(/^\[用户发图[^\n]*\]\n/,''));
  const tried=data.browseHistory??[];
  const pool=subjects.filter(s=>!tried.includes(s.id));
  const offset=(new Date(ms).getDate()+(data.checks??0)*5)%pool.length;
  const rotated=pool.slice(offset).concat(pool.slice(0,offset));
  const score=s=>{
    const at=recent.findIndex(text=>s.match.test(text));
    return at<0?Infinity:at;
  };
  // Offer recent matches first, with a rotating mix of other interests.
  return rotated.sort((a,b)=>score(a)-score(b)).slice(0,7).map(({id,label})=>({id,label}));
}
export function browseQuery(id,choices){
  if(typeof id!=='string'||!choices?.some(t=>t.id===id))return '';
  return subjects.find(t=>t.id===id)?.query??'';
}
export function reserveLookup(data,id){
  data.browsed=(data.browsed??0)+1;
  data.browseHistory=[...(data.browseHistory??[]),id].slice(-6);
}
export function shareKey(result,data,turns){
  if(!result?.verified||result.links?.length!==1||result.passages?.length!==1)return '';
  const url=publicURL(result.links[0].url);
  if(!url||url.length>180||url!==result.links[0].url)return '';
  const site=new URL(url);
  const end=site.pathname.split('/').filter(Boolean).at(-1)??'';
  if(/^(?:search|results?)$/i.test(end)||!site.search&&(!end||/^(?:news|latest|home|updates|index(?:\.html?)?|[^/]+-news)$/i.test(end)))return '';
  const page=url.split('#')[0];
  if(data.previous?.includes(page)||turns.slice(-12).some(t=>t.assistant.includes(page)))return '';
  const key=createHash('sha256').update(page).digest('hex');
  return data.sharedPages?.includes(key)?'':key;
}
