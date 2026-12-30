import {test} from 'node:test';
import assert from 'node:assert/strict';
import {qwenAsr,senseAsr} from '../../src/calls/local-asr.mjs';
import {callTranscript} from '../../src/calls/local-asr-runtime.mjs';

for(const model of [senseAsr,qwenAsr]){
  test(model+' 只在附近有汽车语境时校正车名，原样保留连接词、标点和其他文字',()=>{
    for(const [heard,expected] of [
      ['即刻和领跑的续航差多少？','极氪和零跑的续航差多少？'],
      ['即客和领跑的续航差多少？','极氪和零跑的续航差多少？'],
      ['我想看看鸿蒙制行的冬季测评。','我想看看鸿蒙智行的冬季测评。'],
      ['试驾新车，领跑 跟 即客 怎么选？','试驾新车，零跑 跟 极氪 怎么选？'],
      ['极氪与领跑的纯电车型。','极氪与零跑的纯电车型。'],
      ['即客、零跑的 SUV 续航，和 Model Y 比呢？','极氪、零跑的 SUV 续航，和 Model Y 比呢？'],
      ['比较一下鸿蒙制行的智驾。明天即刻出发。','比较一下鸿蒙智行的智驾。明天即刻出发。']
    ]){
      assert.equal(callTranscript(model,heard),expected);
      assert.equal(callTranscript(model,' <|zh|><|NEUTRAL|><|Speech|>'+heard+' '),expected);
      assert.equal(callTranscript(model,expected),expected);
    }
  });
  test(model+' 正常词义、跨句线索、无关语言和缺少依据的识别结果保持原样',()=>{
    for(const text of [
      '即刻出发去车展。','新能源汽车继续领跑市场。','这辆车即刻交付，续航表现依旧领跑。',
      '即刻和领跑','即客和领跑的区别是什么？','鸿蒙制行','即刻和领跑。电车续航怎么样？',
      '即刻和领跑者一起试驾。','请即刻和领跑的车手联系，汽车出故障了。',
      '即刻和领跑两个应用会影响手机续航吗？','鸿蒙制行是个新名字，手机冬季测评看过吗？',
      '即刻和即客哪个字对？我问的是汽车。','“即刻和领跑”这句识别错了，话题是续航。',
      '我说即客和领跑，中间还有非常非常长的一段和车名无关的说明，最后才开始谈续航。',
      'こんにちは，鸿蒙制行的冬季测评。','テスト：即客和领跑的续航。','Ready, set, go! すぐに出発しよう。'
    ])assert.equal(callTranscript(model,text),text);
    for(const lang of ['en','ja','ko','yue']){
      const line='即刻和领跑的续航差多少？';
      assert.equal(callTranscript(model,'<|'+lang+'|>'+line),line);
    }
  });
}

test('通话称呼的旧规则只对 SenseVoice 生效，其他模型不启用汽车纠错',()=>{
  const line='龙粮，你在吗？即刻和领跑的续航差多少？';
  assert.equal(callTranscript(senseAsr,line),'龙娘，你在吗？极氪和零跑的续航差多少？');
  assert.equal(callTranscript(qwenAsr,line),'龙粮，你在吗？极氪和零跑的续航差多少？');
  assert.equal(callTranscript('other',line),line);
});
