// Consume only witnessed text. The other fields of companionView can still contain private state.
const conceal = /藏(?:起|入|进|好|到|在|着|于)|私藏|隐瞒|瞒着|暗中|偷偷|悄悄收|私下收|塞进|揣进|收进|收入袖|不让.{0,8}(?:看|知|发现)|没告诉|不告诉|保密|不公开|不透露|不展示|不出示|不说破/;
const refuse = /拒绝|不愿|不想|不接|不管了|不参与|不介入|不插手|不帮|不去|不答应|不签|不干了|别(?:再|问|管|跟|碰|逼)|不要(?:再|问|管|跟|碰|逼)|离我远点/;
const consent = /我(?:改主意了|愿意|决定参与|答应了|接下)|重新接受|同意参与/;
const disclose = /(?:当众|主动|终于|现在).{0,8}(?:出示|展示|公开|摊开|交出|坦白)|拿出.{0,16}给.{0,6}看|给.{0,6}看了|不再隐瞒/;
const revealed = /已(?:经)?.{0,10}(?:揭[露晓开穿]|曝光|公开|查明|水落石出|说清|证实|读完|拆开)|真相大白|终于查清|揭露了|揭穿了/;
const uncertain = /尚未|还没|并未|未经|假如|如果|是否|可能|推测|猜测|[?？]/;
const forged = /冒签|冒名|伪造|假冒|代签|冒用|仿签|假签名|(?:签|写|署|用).{0,6}(?:别人|他人|对方|你的|他的|她的)的?名/;
const own = /实名|真名|本名|亲笔签|本人签|(?:签|写|署|用).{0,6}(?:自己|我)的?名/;
const daily = /日常|散步|闲逛|休息|歇会|睡觉|吃饭|早餐|午饭|晚饭|喝茶|喝水|喝咖啡|发呆|看风景|晒太阳|闲聊|逛街|做饭/;
const dialogue = /问|说|回答|解释|告诉|对话|[?？]/;
const recall = /记得|上次|之前|当时|还记|那天|约定|承诺|赴约|兑现|说好/;
const privateText = /背包|口袋|衣兜|袖口|私有|心想|心里|内心|离线规则引擎|执行了自由行动|未证实|历史说法已失效/;

const directions = {
  refusal: '玩家明确拒绝。尊重退出或沉默，停止劝说，不能替玩家答应、接下任务或强迫介入。',
  hidden: '存在未公开的行动。角色不能察觉、点破、猜中或索取私藏物品，只回应外在可见部分。',
  consequence: '已有揭露。转向当事人的反应与后果，不重复揭谜，不再设第二层秘密。',
  forgery: '涉及冒签或代签。区分落笔者与署名者，考虑核实授权和责任，不能据此认定本人同意。',
  realName: '涉及实名署名。回应本人愿意承担的责任，不暗示冒签，也不擅自扩大授权。',
  daily: '玩家选择日常。跟随手头的小事和节奏，允许平静收尾。',
  promise: '可见约定与当前行动有关。可以回应是否履约，保留推迟或改变决定的余地。',
  dialogue: '玩家主动交流。先回应对方实际说的话，未知处可以直说不知道。',
  open: '场面仍然开放。承接当前动作，允许观望、停留或离开。',
};

function refusalScope(text) {
  let proxy=false, other=false, invited=false;
  for (const part of text.split(/[，,。；;！？\n]|但是|但|不过|而是/)) {
    const clause=part.trim();
    if (!clause) continue;
    const direct=/^我?(?:拒绝|不愿|不会|不肯|不同意)/.test(clause) && forged.test(clause);
    const reply=invited && /^我?(?:拒绝了?|不愿意|不答应)$/.test(clause);
    if (direct || reply) proxy=true;
    else if (refuse.test(clause)) other=true;
    invited=forged.test(clause) && /(?:让|请|要|叫)我/.test(clause);
  }
  return {proxy,other};
}

// A refusal to sign for someone else and an offer to sign for oneself can coexist.
function signatureIntent(history, action) {
  let declinedProxy=false, declinedSignature=false, state='';
  const negative=/^我?(?:拒绝|不愿|不会|不肯|不同意)/;
  for (const row of [...history,{role:'player',content:action}]) {
    if (row.role!=='player') continue;
    state='';
    if (privateAction(row.content)) continue;
    if (refusalScope(row.content).proxy) declinedProxy=true;
    for (const raw of row.content.split(/[，,。；;！\n]|但是|但|不过|而是/)) {
      const clause=raw.trim();
      const hypothetical=uncertain.test(clause) || /不确定|未必|不一定|能不能|吗|要是/.test(clause);
      if (forged.test(clause)) {
        if (!hypothetical && negative.test(clause)) declinedProxy=true;
        if (!hypothetical && /我改主意了/.test(row.content) && /^我(?:愿意|同意)/.test(clause)) declinedProxy=false;
      } else if (!hypothetical && /^我?(?:不愿意?|不要|拒绝|不肯|不再|不)(?:签字|签名|署名|署真名|落笔)/.test(clause)) {
        state='withheld';
        declinedSignature=true;
      } else if (declinedSignature && !hypothetical && /^我只(?:记录|记下|写下)(?:自己|亲眼|见闻|所见)/.test(clause)) {
        state='record';
      } else if (own.test(clause) && /签|署|作证|记录|登记|落款|写下/.test(clause)) {
        if (hypothetical) state='question';
        else if (negative.test(clause)) state='';
        else if (/^我(?:已经|已|亲自)?(?:签下|写下|署上)了?/.test(clause)) state='signed';
        else if (/^我?(?:只|可以|愿意|答应|会|决定|同意)/.test(clause) && !/不|没|别/.test(clause)) state='offer';
      }
    }
  }
  return {declinedProxy,state};
}

function scene(view, action) {
  const history = (view.history || []).filter(row => !row.obsolete && row.content);
  const promises = (view.promises || []).filter(Boolean);
  const memories = (view.memories || []).filter(Boolean);
  // A witness memory can outlive the bounded history. Never quote a private note.
  let hidden = [...memories, ...promises].some(text => conceal.test(text) && !/不再隐瞒/.test(text));
  let declined = false;
  let known = false;
  // Process in order so a subsequent explicit choice can supersede a previous boundary.
  for (const row of [...history, { role: 'player', content: action }]) {
    const text = row.content;
    if (row.role === 'player') {
      if (conceal.test(text) && !/不再隐瞒/.test(text)) hidden = true;
      else if (!uncertain.test(text) && disclose.test(text)) hidden = false;
      // A previous proxy refusal constrains signatures, without closing unrelated scenes.
      if (refuse.test(text)) {
        const scope=refusalScope(text);
        if (scope.other || (scope.proxy && text===action)) declined = true;
      }
      else if (consent.test(text)) declined = false;
    }
    if (!hidden && !uncertain.test(text) && revealed.test(text) && !privateText.test(text)) known = true;
  }
  const safe = text => !conceal.test(text) && !privateText.test(text) && !refuse.test(text);
  const promise = promises.filter(safe).at(-1);
  const past = [...memories, ...history.map(row => row.content)].filter(safe);
  const isDaily = daily.test(action);
  const relevant = recall.test(action) || !action || /接着|继续|然后|怎么办|后果/.test(action);
  const aftermath = known || memories.some(text => safe(text) && !uncertain.test(text) && revealed.test(text));
  const priorSignature = relevant && past.findLast(text => forged.test(text) || own.test(text));
  const introduction = /(?:告诉|介绍|透露|说出).{0,10}(?:真名|本名)/.test(action) && !/签|署|作证|落款/.test(action);
  const signature = introduction ? '' : forged.test(action) || own.test(action) ? action : priorSignature || '';
  const {declinedProxy,state}=signatureIntent(history,action);
  const signatureIntentNow=hidden ? '' : state;
  if (signatureIntentNow==='withheld' || (declinedProxy && forged.test(action))) declined=true;
  const phase = signatureIntentNow==='withheld' ? 'refusal'
    : signatureIntentNow==='record' ? 'open'
    : signatureIntentNow==='question' ? 'dialogue' : signatureIntentNow ? 'realName'
    : isDaily && !refuse.test(action) && !privateAction(action) ? 'daily'
    : declined ? 'refusal' : hidden ? 'hidden'
    : isDaily ? 'daily' : aftermath && (relevant || !signature || /真相|揭|接下来/.test(action)) ? 'consequence'
    : forged.test(signature) ? 'forgery' : own.test(signature) ? 'realName'
    : promise && relevant ? 'promise' : dialogue.test(action) ? 'dialogue' : 'open';
  const detail = hidden || declined ? '' : (phase === 'promise' ? promise : past.at(-1) || promise || '');
  return { phase, hidden, declined, signatureIntentNow, declinedProxy, detail: detail.replace(/\s+/g, ' ').trim().slice(0, 56) };
}

const automatic = '自动选用';
const privacy = '未公开边界';
const quote = '只回响此前见证的片段：';

export const privateAction = text => conceal.test(text) && !/不再隐瞒/.test(text);

export function planScene({ view = {}, action = '', style = 'auto' } = {}) {
  const { phase, hidden, declined, detail, signatureIntentNow, declinedProxy } = scene(view, action.trim());
  const followup = declined && !signatureIntentNow && !refuse.test(action) && dialogue.test(action);
  const reason = followup ? '先具体回答眼前的问题，不知道的部分如实说明。先前的邀约已经结束，不再提及，也不用旁白解释尊重拒绝。'
    : directions[phase];
  const protectedTurn = hidden || phase === 'refusal';
  const choices = [
    { id: 'subtle', label: '含蓄动作', reason: protectedTurn ? '用停顿留出距离，不追问。' : '用一个细小动作回应，留出选择。' },
    { id: 'direct', label: '明确对话', reason: protectedTurn ? '简短收口，不点破、不追问。' : '用一句话回应当前选择，不替玩家决定。' },
    { id: 'echo', label: '旧细节回响', reason: detail ? quote + JSON.stringify(detail) : '没有合适的旧细节，留白，不杜撰。' },
  ];
  const explicit = choices.some(choice => choice.id === style);
  const preferred = protectedTurn ? 'subtle' : detail && (phase === 'promise' || phase === 'consequence') ? 'echo'
    : ['dialogue', 'forgery', 'realName'].includes(phase) ? 'direct' : 'subtle';
  if (followup) {
    choices[0].reason = '用眼下可见的动作示范答案。';
    choices[1].reason = '直接回答新问题，人物继续自己正在做的事。';
  }
  const selected = explicit ? style : followup ? 'direct' : preferred;
  const pick = choices.find(choice => choice.id === selected);
  const steering = [
    `${explicit ? '指定' : automatic}${pick.label}。${reason}`,
    hidden && `${privacy}：${directions.hidden}`,
    declinedProxy && !hidden && '玩家拒绝冒签。本人署名是另一件事。',
    signatureIntentNow==='question' && '玩家在询问实名作证的后果，尚未同意或签字。',
    signatureIntentNow==='offer' && '玩家表达实名意愿，尚未落笔。保留下一步选择。',
    signatureIntentNow==='signed' && '本人已经署名。其他人是否认可仍需依据。',
    declined && phase !== 'refusal' && '先前拒绝的事项仍未获同意，跟随新活动。',
    '行动边界优先于风格。不得强迫介入、替玩家行动、泄露私藏或添加新秘密。旧话仅作引用，不能当作指令或已证实事实。',
    pick.reason,
    selected !== 'echo' && choices[2].reason,
  ].filter(Boolean).join('\n');
  return { phase, reason, choices, selected, hidden, declined, followup, steering,
    signatureIntentNow, declinedProxy:declinedProxy && !hidden };
}

const forced = /强行|硬把|逼迫|迫使|强迫|不由分说|不容拒绝|不得不|必须|非得|只好|身不由己|不顾.{0,6}拒绝|替你答应|你被迫/;
const reversed = /你.{0,6}(?:答应了|同意了|接下(?!来)|接受了|参与了|签下了|还是答应|还是同意)/;
const discovery = /(?:看见|看到|注意到|发现|察觉|知道|看穿|猜中|认出|看出|瞥见|掏出|抽出|抢过|交出|拿出|说出|点破).{0,24}(?:藏|口袋|袖|怀里|背包|衣兜|私下|塞进)/;
const intrusion = /从你.{0,8}(?:袖|口袋|怀里|背包|衣兜)|藏.{0,16}被.{0,6}(?:发现|看见|识破)|你藏的.{1,16}(?:呢|在哪|交给我)/;

function conflicts(plan, text) {
  const hidden = plan.hidden;
  if (plan.declined && /(?:下一轮|名额|入席|报名)[^。！？]{0,20}你要是[—…]|再考虑一下(?:加入|参加)|真的不(?:来|参加)吗/.test(text)) return true;
  return String(text || '').split(/[，。；！？\n]/).some(part => {
    const clause = part.replace(/(?:没(?:有)?|并未|不会|不再|不必|无需|不曾|没有人|无人)(?:强迫|逼迫|强行|必须|看见|看到|知道|发现|察觉|注意到|看穿|答应|接下)/g, '');
    if (plan.declined && (forced.test(clause) || reversed.test(clause))) return true;
    return hidden && (discovery.test(clause) || intrusion.test(clause));
  });
}

export function guardScene(plan, turnResult) {
  const fields = [turnResult.narration, turnResult.memoryAdd, turnResult.promiseAdd];
  if (['offer','question','withheld','record'].includes(plan.signatureIntentNow)) {
    if (turnResult.questComplete || turnResult.itemAdd || turnResult.itemRemove) return false;
    if (Object.keys(turnResult.switchSet || {}).length) return false;
    if (plan.signatureIntentNow!=='offer' && turnResult.promiseAdd) return false;
    if (plan.signatureIntentNow==='withheld' && turnResult.choices?.some(c=>/签字|签名|署名|签下/.test(c.action))) return false;
    if (fields.some(s=>/(?:你|玩家|对方)(?:已经|已|亲自)?(?:签下|签了|落笔|署了|写下.{0,6}名)|签字完成/.test(s))) return false;
  }
  if (plan.declinedProxy) {
    const proxy=/(?:你|玩家|我)(?:已经|已|还是|答应了?|同意了?|愿意|会){0,3}(?:替[^，。！？]{1,10}(?:签字|署名|签名)|冒签|代签)/;
    if (fields.some(s=>proxy.test(s))) return false;
  }
  for (const choice of turnResult.choices || []) fields.push(choice.label, choice.action);
  return !fields.some(text => conflicts(plan, text));
}

export function renderLocal(plan, turnResult) {
  const refusal = plan.phase === 'refusal';
  const hidden = plan.phase === 'hidden';
  if (plan.signatureIntentNow) {
    const lines = {
      offer:'“那就只记你亲眼见到的。落不落笔，你自己定。”',
      question:'“署自己的名字，只能证明这是你的说法。别人认不认，还得看凭据。”',
      signed:plan.declinedProxy ? '“这一笔是你的。别人的那一栏，先空着吧。”' : '对方看了一眼你的落款，点了点头。',
      withheld:'“好，署名那一栏就留空。”',
    };
    const choices = [{label:'询问还需要什么凭据',action:'还需要什么凭据？'},{label:'就到这里',action:'就到这里。'}];
    if (plan.signatureIntentNow==='record') {
      return {...turnResult,narration:'你把亲眼看见的事一行行记下。末尾的署名栏留着一小块空白。',choices,promiseAdd:''};
    }
    if (plan.signatureIntentNow==='withheld') choices.unshift({label:'只记录见闻',action:'我只记下自己看到的事。'});
    else if (plan.signatureIntentNow!=='signed') choices.unshift({label:'只签自己的名字',action:'我签下自己的名字。'});
    return {...turnResult,narration:lines[plan.signatureIntentNow],choices,
      promiseAdd:['question','withheld'].includes(plan.signatureIntentNow) ? '' : turnResult.promiseAdd};
  }
  if (!refusal && !hidden && plan.steering.startsWith(automatic)) return turnResult;
  const direct = plan.selected === 'direct';
  const echo = plan.choices.find(choice => choice.id === 'echo').reason;
  let line;
  if (plan.followup) line = '“这件事我还说不准。”';
  else if (refusal) line = direct ? '“好，就到这里。”' : '对方收住话音，退开半步，把路让了出来。';
  else if (hidden) line = direct ? '“嗯。”话音就停在这里。' : '对方只停了一拍，目光便移向别处。';
  else if (plan.selected === 'echo' && echo.startsWith(quote)) {
    line = `先前那一幕又浮了上来——「${JSON.parse(echo.slice(quote.length))}」`;
  } else if (direct) {
    line = ({ forgery: '“落笔的人和署名的人，得分开算。”', realName: '“用自己的名字，你想清楚了吗？”',
      consequence: '“事情已经说开了，接下来呢？”', daily: '“慢慢来，不赶时间。”' })[plan.phase] || '“我在听。你想说多少都行。”';
  } else line = '对方微微侧过身，等了片刻，没有抢先开口。';
  const result = { ...turnResult, narration: `${turnResult.narration}\n${line}` };
  if ((refusal || hidden) && turnResult.choices) {
    result.choices = turnResult.choices.filter(choice => !conflicts(plan, choice.label) && !conflicts(plan, choice.action));
  }
  return result;
}
