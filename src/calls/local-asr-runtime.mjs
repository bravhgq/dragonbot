import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {createRequire} from 'node:module';
import {join} from 'node:path';
import {asrManifest,qwenAsr,senseAsr,validSenseLanguage} from './local-asr.mjs';

// Sherpa's stream hotwords require a transducer. Keep SenseVoice's token IDs
// intact and correct only direct forms of address in answered calls. The
// desktop wake matcher deliberately uses the unmodified recognition result.
const senseNames=[
  [/大(?:飞鱼|非鱼|飞宇|肥余|肥渔|贼鱼)/gu,'大肥鱼'],
  [/(?:龙粮|龙良|龙酿|龙鸟|隆娘|农娘|浓娘)/gu,'龙娘']
];
const greeting=/(?:^|[。！？!?])\s*(?:(?:嗯+|喂|嗨|嘿|哎|哈喽|你好呀?|早安|晚上好|晚安)[，,、\s]*)?$/u;
const address=/^[啊呀哎]?[，,、\s]*(?:$|[。！？!?…]|你|在吗|在不在|帮我|听[得到见]|醒醒|早安|晚安|早上好|晚上好|陪我|能不能|我们|咱们|今天|明天|怎么|别闹)/u;

// 只在同一句的近邻找汽车线索。「即刻」「领跑」须以两个不同车名并列出现，
// 单独用作副词、动词时，即使谈论汽车也保留原文。
const carContext=/汽车|车企|车型|车展|新车|电车|买车|选车|试驾|纯电|混动|增程|智驾|落地价|\b(?:SUV|MPV)\b/iu;
// 续航、冬测也可能谈的是别的产品，须直接修饰这两个品牌或鸿蒙智行。
const carReview=/^(?:谁家?|哪[个家款])?(?:的\s*)?(?:续航|冬测|冬季\s*(?:测评|评测|测试))/u;
const carTerms=/(即[刻客]|极氪|领跑|零跑)(\s*(?:和|跟|与|以及|还是|对比|、)\s*)(即[刻客]|极氪|领跑|零跑)|鸿蒙制行/gu;
function correctCarTerms(text){
  return text.replace(/[^。！？.!?；;\r\n]+/gu,line=>{
    if(/[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(line))return line;
    return line.replace(carTerms,(heard,first,link,last,index)=>{
      const left=line.slice(Math.max(0,index-18),index);
      const right=line.slice(index+heard.length,index+heard.length+18).trimStart();
      if(!carContext.test(left)&&!carContext.test(right)&&!carReview.test(right))return heard;
      if(/["“「『《]$/u.test(left)||/^(?:者|员|队|团|的(?:人|选手|队员|赛?车手|运动员|骑手|司机|朋友|那位))/u.test(right))return heard;
      if(!first)return '鸿蒙智行';
      if(first.endsWith('跑')===last.endsWith('跑'))return heard;
      return first.endsWith('跑')?'零跑'+link+'极氪':'极氪'+link+'零跑';
    });
  });
}
export function callTranscript(model,raw){
  let text=raw.replace(/<\|[^|]*\|>/gu,'').trim().slice(0,1300).toWellFormed();
  if(model===senseAsr){
    for(const [variants,name] of senseNames){
      text=text.replace(variants,(word,index,line)=>
        greeting.test(line.slice(0,index))&&address.test(line.slice(index+word.length))?name:word);
    }
  }
  if((model===senseAsr||model===qwenAsr)&&!/<\|(?:ja|en|ko|yue)\|>/iu.test(raw))return correctCarTerms(text);
  return text;
}

// Both workers run in the installed ASR directory, without account access.
// Validate the same pinned artifacts before either process loads a model.
export async function openAsrEngine(model,language){
  const files=asrManifest(model);
  if(!files)throw Error('Unknown ASR model');
  if(!validSenseLanguage(language))throw Error('Unknown ASR language');
  for(const [file,{hash}] of Object.entries(files)){
    const digest=createHash('sha256');
    for await(const chunk of createReadStream(file))digest.update(chunk);
    if(digest.digest('hex')!==hash)throw Error('ASR model mismatch');
  }
  const sherpa=createRequire(import.meta.url)(join(process.cwd(),'node_modules','sherpa-onnx-node'));
  const sampleRate=16000;
  const backend=model===qwenAsr?{
    qwen3Asr:{convFrontend:qwenAsr+'/conv_frontend.onnx',encoder:qwenAsr+'/encoder.int8.onnx',
      decoder:qwenAsr+'/decoder.int8.onnx',tokenizer:qwenAsr+'/tokenizer',hotwords:''},tokens:''
  }:{
    senseVoice:{model:'model.int8.onnx',language,useInverseTextNormalization:1},tokens:'tokens.txt'
  };
  const recognizer=new sherpa.OfflineRecognizer({
    featConfig:{sampleRate,featureDim:80},
    modelConfig:{...backend,numThreads:3,provider:'cpu',debug:0}
  });
  return {sherpa,recognizer,sampleRate};
}
