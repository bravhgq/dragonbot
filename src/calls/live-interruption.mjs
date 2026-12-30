// GPT-Live is full duplex. An input transcript is not a request to cancel audio.
// Decide once on the server, using the time on the audio track, not the speed
// at which fragments happen to cross the network. No microphone samples here.
const clean=s=>s.normalize('NFKC').toLowerCase().replace(/[ァ-ヶ]/gu,c=>String.fromCharCode(c.charCodeAt(0)-96))
  .replace(/[^\p{L}\p{N}]/gu,'');
const label=/[\[【（(〈<]\s*(?:background\s*)?(?:noises?|music|silence|laughter|laugh(?:s|ing)?|cough(?:s|ing)?|breath(?:ing)?|rustling|applause|inaudible|unintelligible|unk|噪音|噪声|背景音|背景噪[音声]|[笑嗽咳]声|咳嗽声?|呼吸声?|环境音|杂音|杂声|音乐|音乐声|无声|听不清|静音|衣服摩擦声|掌声|物音|咳|雑音|笑い声)\s*[\]】）)〉>]/giu;
const sounds=/^(?:noise|silence|music|laughter|coughing|inaudible|咳嗽声|咳嗽|笑声|呼吸声|背景噪声|杂音|噪音|麦克风杂音|环境音|摩擦声|ざわざわ|雑音)$/u;
// Consume one expression at a time. Long laughter and repeated "mm-hmm"
// cannot cause backtracking across earlier tokens.
const cue=/[嗯唔呃呐呣噢喔哦啊呀哎哼哈呵嘿诶额欸哇嘻哟咳嗨噗啧嘛啦呢咯哒]+|对的?|是[的啊呀]|就是|确实|没错|好[的啊呀哇吧]?|行|可以|懂了|知道了|明白了|原来如此|这样[啊呀]?|有道理|真的?[啊呀]|我在听|你(?:接着|继续)(?:说|讲)?|继续(?:说|讲)?|慢慢说|你说|您说|谢谢|[mh]+|yep|yes|yeah|right|ok(?:ay)?|uh(?:huh)?|aha|goon|なるほど|はい|そう(?:ですか|だね|か)?|うん|ふん|ええ|ああ|へえ|へー|は/uy;
function backchannel(s){
  cue.lastIndex=0;
  while(cue.lastIndex<s.length)if(!cue.test(s))return false;
  return !!s;
}
const politePrefix=/^(?:请|麻烦你|你|先|给我|喂|那个|我说|阿斯特拉|阿斯特莉亚|astra|[嗯啊诶哎哦呃欸])+/u;
const cut=/^(?:停(?:$|下|一|止|说|吧|啊|了|啦|停|住)|暂停|等(?:等|一下|一等|会儿?|下|一会)|打住|打断|住口|闭嘴|别(?:说|讲|念|读|继续|出声)|不要(?:等|再?说|再?讲|再?念|再?读|继续)|不用(?:说|继续)|够了|安静一下|听我(?:说|讲)|我来(?:说|讲)|让我(?:来说|说|讲)|不对|说错了|换个话题|下一问|ちょっと待|まって|待って|やめて|止めて|すとっぷ|stop$|stopplease|stoptalking|please(?:stop|wait)|wait$|waitaminute|holdon|letmespeak)/u;
const word=/[\p{N}\p{L}]/u;
const kana=/[ぁ-んァ-ヿ]/u;
const speechMs=700;
const maxGapMs=600;
const explicit=s=>cut.test(s)||cut.test(s.replace(politePrefix,''));
const echo=(plain,source,language)=>{
  if(!plain||!source)return false;
  if(language==='zh'){
    if(explicit(plain))return false;
  }else if(!kana.test(source))return false;
  const ref=clean(source);
  return plain.length>=2&&ref.includes(plain)||ref.length>=5&&plain===ref+ref;
};
export function speechGate(language='ja'){
  let parts=[],tail='',tailUntil=0;
  function clear(){parts=[];tail='';tailUntil=0;}
  function rememberVoice(ja){
    tail=typeof ja==='string'?ja:'';
    tailUntil=Date.now()+1250;
  }
  function combined(){
    const head=parts[0],last=parts.at(-1);
    return {...last,start_ms:head.start_ms,delta:parts.map(x=>x.delta).join('')};
  }
  function take(){
    const event=combined();parts=[];return event;
  }
  // Save short *questions* for the boundary instead of clipping the current
  // sentence. A stray sound or one ambiguous syllable never starts a reply.
  function atBoundary(){
    if(!parts.length)return;
    const event=take(),s=clean(event.delta);
    if((s.length>=2||/[?？]/u.test(event.delta))&&!backchannel(s)&&!sounds.test(s))return event;
  }
  function push(event,{busy=false,ja='',voiceText=ja,draft=false}={}){
    const e={...event,delta:event.delta.slice(0,1500).replace(label,'')};
    if(!e.delta.trim())return;
    const unit=clean(e.delta);
    if(sounds.test(unit))return;
    if(!busy){
      parts=[];
      if(Date.now()<tailUntil&&unit.length>=3&&echo(unit,tail,language))return;
      return e;
    }
    if(!word.test(e.delta)){
      if(parts.length&&/[?？]/u.test(e.delta))parts.at(-1).delta+='？';
      return;
    }
    const prev=parts.at(-1);
    if(prev&&e.end_ms<prev.end_ms)return;
    if(prev&&e.start_ms-prev.end_ms>maxGapMs)parts=[];
    if(!parts.length&&backchannel(unit))return;
    parts.push(e);
    if(parts.length>16)parts.shift();
    const joined=combined(),s=clean(joined.delta);
    if(echo(s,voiceText,language)||Date.now()<tailUntil&&echo(s,tail,language)){
      // Do not count a speaker echo towards the duration of real speech.
      parts=[];return;
    }
    if(explicit(s))return take();
    if(backchannel(s)||sounds.test(s)){parts=[];return;}
    if(draft)return take();
    // 本机识别的时间轴保留了前后留白。按有效发声时长限制每段贡献，仍然去掉重叠部分。
    let ms=0,end=-1;
    for(const p of parts){
      const duration=Math.max(0,p.end_ms-Math.max(end,p.start_ms));
      ms+=Number.isFinite(p.voicedMs)&&p.voicedMs>=0?Math.min(duration,p.voicedMs):duration;
      end=Math.max(end,p.end_ms);
    }
    const letters=Array.from(s);
    if(ms>=speechMs&&letters.length>=4&&new Set(letters).size>=3)return take();
  }
  return {push,atBoundary,rememberVoice,clear};
}
