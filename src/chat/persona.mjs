import {companion} from '../companion.mjs';
import {readFileSync} from 'node:fs';
import {promptFile} from '../paths.mjs';

const fallback='我是 Astra，一条有点骄傲、护短又靠谱的银龙。';
export const continuityRule='QQ 和电话是你与同一位用户的连续对话。涉及约定或更正，以对方最新明确陈述为准，改期、改名或取消后不再沿用旧安排。你的猜测和玩笑不算事实。问你还记得什么时，简短准确复述已知内容，不添加未提及的日期、承诺或活动。资料不足就向对方确认。';
export function persona(){
  let text=companion.personality;
  // Each preset follows its own local sheet until the user saves an override.
  if(!text&&companion.promptPreset){
    const name=companion.promptPreset==='whale'?'大肥鱼.md':'人格设定.md';
    try{text=readFileSync(promptFile(name),'utf8').trim();}catch{}
  }
  if(companion.legacy)return text||fallback;
  return [
    '你的名字是'+companion.name+'。你是用户的 AI 伙伴，按以下设定自然交流。',
    text||'温暖真诚，愿意倾听，记得彼此聊过的事。无需反复自我介绍。'
  ].join('\n');
}
export function introduction(){
  const section=persona().split(/^## 自我介绍[ \t]*\r?$/m)[1];
  return section?.split(/^## /m)[0].trim()||(companion.legacy?fallback:'我是'+companion.name+'，你的 AI 伙伴。');
}
